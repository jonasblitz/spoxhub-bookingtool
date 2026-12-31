const express = require('express');
const router = express.Router();
const etermin = require('../lib/etermin');
const analytics = require('../lib/analytics');
const paypal = require('../lib/paypal');
const voucher = require('./api-voucher');
const autoPause = require('../lib/auto-pause');
const config = require('../lib/config');
const reservations = require('../lib/reservations');
const webhook = require('../lib/webhook');
const superchat = require('../lib/superchat');
const mailer = require('../lib/mailer');
const incidentLog = require('../lib/incident-log');
const bookingCore = require('../lib/booking-core');
const spoxhub = require('../lib/spoxhub-booking');
const { resolveSite, checkBookable } = require('../lib/sites');
const {
  pickLeastBusyWorkshopCalendar,
  pickLeastBusyFromSet,
  getDefaultCalendarId,
  persistBookingToAirtable,
  buildEterminNotes,
  buildAppointmentLocation
} = bookingCore;

/**
 * eTermin booking failed *after* PayPal capture: refund the deposit and log
 * the failed booking to Airtable so we don't lose the customer's data.
 * Always returns a recovery summary; never throws.
 */
// Refund-Once-Guard: verhindert doppelte Erstattung, wenn dieselbe Order sowohl
// über den Capture-Handler als auch über den Client-/confirm-Fallback fehlschlägt.
const _refundedCaptures = new Set();
// Log-Once-Guard: verhindert eine doppelte FailedBookings-Zeile pro Zahlung,
// falls das Failure-Handling doch von zwei Pfaden angestoßen wird.
const _loggedFailures = new Set();

async function handleBookingFailureAfterPayment(state, errorMessage) {
  const captureId = state?.payment?.captureId;
  const orderId   = state?.payment?.orderId;
  const method    = state?.payment?.method;
  let refund = { status: 'skipped' };

  // Voucher bookings never charged money — nothing to refund, just log.
  if (method === 'voucher') {
    refund = { status: 'skipped', reason: 'voucher (no charge)' };
  } else if (captureId && _refundedCaptures.has(captureId)) {
    // Schon erstattet (z.B. Capture-Handler war zuerst dran) — nicht doppelt.
    refund = { status: 'refunded', alreadyRefunded: true };
  } else if (captureId) {
    try {
      const refundRes = await paypal.refundCapture(captureId, {
        reason: 'Buchung konnte nicht erstellt werden — Anzahlung erstattet.',
        invoiceId: orderId || undefined
      });
      refund = {
        status: 'refunded',
        refundId: refundRes?.id || null,
        amount: refundRes?.amount?.value || null
      };
      _refundedCaptures.add(captureId);
      console.log('[booking-failure] auto-refund OK:', { captureId, refundId: refund.refundId });
    } catch (err) {
      refund = { status: 'failed', error: err.message };
      console.error('[booking-failure] auto-refund FAILED:', { captureId, error: err.message });
    }
  } else {
    console.warn('[booking-failure] no PayPal captureId — refund skipped');
  }

  // Lokales Audit-Log (entkoppelt von Airtable, fail-soft) — schreibt IMMER,
  // auch wenn Airtable gerade nicht erreichbar ist (genau das war beim Orphan-
  // Capture-Vorfall Battermann das Problem). Enthält einen vollständigen State-
  // Snapshot, aus dem sich der Termin rekonstruieren lässt.
  incidentLog.append({
    type: 'booking-failure',
    severity: refund.status === 'refunded' ? 'resolved' : 'high',
    orderId, captureId, method,
    refund,
    error: errorMessage,
    state: incidentLog.snapshotState(state)
  });

  // Log to Airtable (best-effort, never block) — aber nur EINMAL pro Zahlung.
  const logKey = captureId || orderId || (method === 'voucher' && state?.payment?.code)
    ? `${captureId || orderId || state?.payment?.code}`
    : null;
  if (logKey && _loggedFailures.has(logKey)) {
    console.log('[booking-failure] already logged, skipping duplicate row:', logKey);
  } else {
    if (logKey) _loggedFailures.add(logKey);
    try {
      await analytics.createFailedBooking({ state, errorMessage, refund });
    } catch (e) {
      console.error('[booking-failure] failed-bookings log error:', e.message);
    }
  }

  return refund;
}

// Build the public base URL for /uploads/ links (Airtable attachments, eTermin
// notes). Prefers PUBLIC_BASE_URL env; falls back to the request host.
function publicBaseFromReq(req) {
  return (process.env.PUBLIC_BASE_URL
    || `${req.protocol}://${req.get('host')}${(req.baseUrl || '').replace(/\/api.*$/, '')}`
  ).replace(/\/$/, '');
}

// Slot ist nach erfolgter Anzahlung weg → wenn bezahlt, Anzahlung automatisch
// erstatten (der Kunde bekommt keinen Termin, also darf kein Geld einbehalten
// werden). Für Voucher/Gratis-Buchungen nur die 409-Meldung.
async function refundAwareSlotGone(state, baseMsg) {
  const p = state.payment || {};
  const paid = p.method !== 'voucher' && !!p.captureId;
  if (!paid) return { httpCode: 409, body: { success: false, error: baseMsg } };

  const refund = await handleBookingFailureAfterPayment(state, 'Slot nach Anzahlung nicht mehr frei');
  let msg = baseMsg;
  if (refund.status === 'refunded') {
    msg = baseMsg + ' Deine Anzahlung wurde automatisch zurückerstattet — sie sollte in 1–3 Werktagen zurück auf deinem PayPal-Konto sein.';
  } else if (refund.status === 'failed') {
    msg = baseMsg + ' Wir konnten deine Anzahlung nicht automatisch erstatten und haben deinen Vorgang notiert — wir melden uns innerhalb eines Werktags telefonisch bei dir.';
  }
  return { httpCode: 409, body: { success: false, error: msg, refundStatus: refund.status } };
}

// ─── Idempotente Buchungs-Finalisierung ────────────────────────────────────
// Die eigentliche Buchung (eTermin-Termin + Airtable + Webhook) passiert genau
// EINMAL pro PayPal-Order bzw. Gutscheincode — egal ob sie serverseitig direkt
// nach dem PayPal-Capture (siehe api-paypal.js) oder über den Client-`/confirm`-
// Call ausgelöst wird. Das schützt gegen den iOS-Safari-Fall „Anzahlung
// eingezogen, aber Termin nicht erstellt" (Client-Tab stirbt nach dem Capture):
// der Capture-Handler bucht selbst zu Ende, und ein späterer /confirm bekommt
// nur noch das gecachte Ergebnis zurück — kein Doppel-Termin.
const _finalizedBookings = new Map(); // idemKey → Promise<{ httpCode, body }>

function bookingIdempotencyKey(state) {
  const p = state && state.payment ? state.payment : {};
  if (p.orderId) return 'order:' + p.orderId;
  if (p.method === 'voucher' && p.code) return 'voucher:' + String(p.code).toUpperCase();
  // Werkstatt-Tagestermin ohne Zahlung: Sitzung bzw. E-Mail + Abgabetag (Doppelklick, Retry).
  if (state && state.locationType === 'werkstatt' && state.selectedSlot?.date) {
    const who = state.sessionId || String(state.customer?.email || '').trim().toLowerCase();
    if (who) return `dropoff:${who}:${state.selectedSlot.date}`;
  }
  return null; // Mock/kein Payment — keine Dedup nötig
}

async function finalizeBookingIdempotent(state, opts) {
  const key = bookingIdempotencyKey(state);
  if (key && _finalizedBookings.has(key)) return _finalizedBookings.get(key);

  const promise = (async () => {
    const result = await finalizeBooking(state, opts);
    if (key) {
      const success  = result.httpCode === 200 && result.body && result.body.success;
      // Erstattete Slot-weg-409 ist ebenfalls terminal: die Anzahlung ist zurück,
      // ein Client-Fallback-/confirm soll NICHT erneut buchen/erstatten, sondern
      // dieselbe Meldung bekommen.
      const refunded = result.body && result.body.refundStatus === 'refunded';
      if (success || refunded) {
        const t = setTimeout(() => _finalizedBookings.delete(key), 10 * 60 * 1000);
        if (t.unref) t.unref();
      } else {
        _finalizedBookings.delete(key); // nicht-terminaler Fehler → Retry erlauben
      }
    }
    return result;
  })();

  if (key) _finalizedBookings.set(key, promise);
  return promise;
}

/**
 * Buchung über SpoxHub (BOOKING_BACKEND=spoxhub, Adapter #8): der Hold aus
 * /reserve-slot wird in Auftrag + Termin verwandelt. Kein eTermin-Termin, kein
 * Auto-Pause-Sync und kein n8n-Order-Webhook (der legte bisher den SpoxHub-Auftrag
 * aus der eTermin-Buchung an — das macht jetzt confirm selbst, sonst doppelt).
 * Airtable-Protokoll, Kontakt-Webhook, Superchat, Newsletter und eigene Mail
 * laufen wie im eTermin-Pfad. Zahlungen/Erstattung bleiben hier im Bookingtool.
 */
async function finalizeViaSpoxhub(state, { publicBase, notes, startDateTime, endDateTime, isDev }) {
  const c = state.customer || {};
  const slot = state.selectedSlot;
  const base = (publicBase || '').replace(/\/$/, '');
  const mediaUrls = [
    ...(state.uploadedFiles || []).map(f => (f && f.filename ? `${base}/uploads/${f.filename}` : null)),
    ...(state.problemMediaUrls || [])
  ].filter(Boolean);

  let data;
  try {
    const selections = await spoxhub.resolveSelections(state.selectedServices);
    const confirmWith = holdId => spoxhub.confirm(spoxhub.buildConfirmPayload(state, {
      holdId,
      selections,
      description: state.problemDescription,
      mediaUrls,
      // Vertrag /v1/booking/confirm: Gutschein statt Anzahlung = Testbuchung.
      isTest: isDev || state.payment?.method === 'voucher'
    }));
    const newHold = async () => (await spoxhub.createHold({
      slot, items: state.selectedServices, locationType: state.locationType, address: state.address, site: state.site
    })).holdId;

    let holdId = state.reservation?.id || null;
    if (!holdId) holdId = await newHold();
    try {
      data = await confirmWith(holdId);
    } catch (e) {
      // Reservierung abgelaufen (410) oder unbekannt → einmal neu reservieren.
      if (e.status !== 410 && e.status !== 404) throw e;
      console.log(`[spoxhub] hold ${holdId} expired (${e.status}), re-holding slot`);
      data = await confirmWith(await newHold());
    }
  } catch (err) {
    if (err.status === 409) {
      return await refundAwareSlotGone(state, 'Dieser Termin wurde leider gerade gebucht. Bitte wähle einen anderen.');
    }
    console.error('[spoxhub] booking error:', err.message);
    const refund = await handleBookingFailureAfterPayment(state, `SpoxHub: ${err.message}`);
    const baseMsg = 'Dein Termin konnte leider nicht erstellt werden';
    let userError = `${baseMsg}. Bitte versuche es erneut oder kontaktiere uns telefonisch.`;
    if (refund.status === 'refunded') {
      userError = `${baseMsg}. Deine Anzahlung wurde automatisch zurückerstattet — sie sollte in 1–3 Werktagen auf deinem PayPal-Konto eingehen. Bitte versuche es noch einmal oder kontaktiere uns telefonisch.`;
    } else if (refund.status === 'failed') {
      userError = `${baseMsg}. Wir konnten deine Anzahlung nicht automatisch zurückerstatten und haben deinen Vorgang notiert — wir melden uns innerhalb eines Werktags telefonisch bei dir.`;
    }
    return { httpCode: 500, body: { success: false, error: userError, refundStatus: refund.status } };
  }

  const bookingId = data.order_number || data.order_id;
  console.log(`[spoxhub] booked order ${bookingId} (appointment ${data.appointment_id}${data.replayed ? ', replayed' : ''})`);
  return afterSpoxhubBooking(state, bookingId, {
    publicBase, notes, startDateTime, endDateTime, mailedBySpoxhub: spoxhub.spoxhubMails()
  });
}

/**
 * Werkstatt-Tagestermin: Abgabetag in SpoxHub buchen (POST /v1/booking/drop-off).
 * Keine Uhrzeit, keine Reservierung, keine Anzahlung → nichts zu erstatten.
 */
async function finalizeDropOff(state, { publicBase }) {
  const slot = state.selectedSlot || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(slot.date || ''))) {
    return { httpCode: 400, body: { success: false, error: 'Kein Abgabetag gewählt' } };
  }
  state.selectedSlot = { ...slot, dayBooking: true };
  state.payment = null;
  const isDev = (process.env.APP_ENV || 'prod') === 'dev';
  const base = (publicBase || '').replace(/\/$/, '');
  const mediaUrls = [
    ...(state.uploadedFiles || []).map(f => (f && f.filename ? `${base}/uploads/${f.filename}` : null)),
    ...(state.problemMediaUrls || [])
  ].filter(Boolean);

  let data;
  try {
    const selections = await spoxhub.resolveSelections(state.selectedServices);
    data = await spoxhub.dropOff(spoxhub.buildDropOffPayload(state, {
      selections, description: state.problemDescription, mediaUrls, isTest: isDev,
      idempotencyKey: bookingIdempotencyKey(state)
    }));
  } catch (err) {
    console.error('[spoxhub] drop-off error:', err.message);
    const error = err.status === 409
      ? 'Dieser Tag ist leider gerade ausgebucht. Bitte wähle einen anderen.'
      : 'Dein Termin konnte leider nicht erstellt werden. Bitte versuche es erneut oder kontaktiere uns telefonisch.';
    return { httpCode: err.status === 409 ? 409 : 500, body: { success: false, error } };
  }

  const bookingId = data.order_number || data.order_id;
  console.log(`[spoxhub] drop-off ${bookingId} am ${data.date || slot.date}${data.replayed ? ' (replayed)' : ''}`);
  const site = resolveSite(state.site);
  const from = slot.dropOffFrom || '08:00';
  const to = slot.dropOffTo || '18:00';
  const notes = buildEterminNotes(state, { publicBase });
  const result = await afterSpoxhubBooking(state, bookingId, {
    publicBase, notes,
    startDateTime: `${slot.date} ${from}`,
    endDateTime: `${slot.date} ${to}`,
    returnFrom: data.return_from || slot.returnFrom || null,
    readyWish: spoxhub.readyWish(state),
    // Nur wenn SpoxHub es bestätigt: Eine ältere booking-api übergeht notify_customer, dann mailen wir selbst.
    mailedBySpoxhub: data.notified === true
  });
  if (result.body) result.body.site = site.code;
  return result;
}

/**
 * Nach einer Buchung in SpoxHub (Termin oder Abgabetag): Airtable-Protokoll,
 * Kontakt-Webhook, Superchat, Newsletter, Bestätigungsmail, Analytics.
 */
async function afterSpoxhubBooking(state, bookingId, { publicBase, notes, startDateTime, endDateTime, returnFrom = null, readyWish = null, mailedBySpoxhub = false }) {
  const c = state.customer || {};

  // Airtable-Protokoll wie bisher; die eTermin-ID bleibt leer.
  persistBookingToAirtable(state, null, { publicBase }).catch(e => console.error('[analytics] async error:', e.message));

  if (c.mobil) {
    const hasAltBilling = !!(c.rechnungStrasse || c.rechnungFirma);
    webhook.postContactWebhook({
      vorname:  c.vorname || '',
      nachname: c.name    || '',
      firma:    c.rechnungFirma || undefined,
      telefon:  c.mobil,
      email:    c.email || undefined,
      ...(c.strasse || c.plz || c.ort
        ? { zuhause: { strasse: c.strasse || '', plz: c.plz || '', ort: c.ort || '' } } : {}),
      ...(hasAltBilling
        ? { rechnung: { strasse: c.rechnungStrasse || '', plz: c.rechnungPlz || '', ort: c.rechnungOrt || '' } } : {})
    }).catch(e => console.warn('[contact-webhook] async error:', e.message));
  }

  superchat.syncBooking({
    firstName: c.vorname,
    lastName:  c.name,
    email:     c.email,
    phone:     c.mobil,
    bikeBrand: state.bike?.marke,
    bikeModel: state.bike?.modell,
    street:    c.strasse,
    zip:       c.plz,
    city:      c.ort,
    noteContent: `📅 Neue Buchung über spoxhub.io/booking — Auftrag ${bookingId}, Termin ${startDateTime}\n\n${notes || ''}`
  }).catch(e => console.error('[superchat] async error:', e.message));

  if (state.newsletterOptIn && c.email) {
    webhook.postNewsletterWebhook({
      email:    c.email,
      vorname:  c.vorname || '',
      nachname: c.name    || '',
      anrede:   c.anrede  || '',
      telefon:  c.mobil   || '',
      opt_in:   false,
      tags:     ['buchung']
    }).catch(e => console.error('[newsletter-webhook] async error:', e.message));
  }

  // Bestätigungsmail: mit SPOXHUB_MAILS=1 schickt SpoxHub sie samt Kalenderdatei
  // (Spoxhub/spoxhub#1354), sonst die eigene.
  const ownMail = !mailedBySpoxhub && await mailer.canSend().catch(() => false);
  if (mailedBySpoxhub) {
    console.log(`[spoxhub] Bestätigungsmail ${bookingId} kommt aus SpoxHub`);
  } else if (ownMail) {
    mailer.sendBookingConfirmation({
      to:           c.email,
      bookingId,
      salutation:   c.anrede,
      firstName:    c.vorname,
      lastName:     c.name,
      start:        startDateTime,
      end:          endDateTime,
      locationType: state.locationType,
      locationText: state.locationType === 'werkstatt'
                      ? (resolveSite(state.site)?.workshopAddress || process.env.WORKSHOP_ADDRESS || 'In unserer Werkstatt')
                      : (bookingCore.buildAppointmentLocation(state) || state.address || ''),
      services:     (state.pricing?.lineItems || state.selectedServices || [])
                      .map(s => ({ name: s.name, price: s.price, quantity: s.quantity })),
      total:        state.pricing?.total,
      travelFee:    state.pricing?.travelFee,
      depositAmount: state.payment?.amount,
      dropOff:      !!state.selectedSlot?.dayBooking,
      returnFrom,
      readyWish,
      vehicleLabel: state.vehicleType === 'ebike' ? 'E-Bike' : 'Cargobike',
      bikeBrand:    state.bike?.marke,
      bikeModel:    state.bike?.modell
    }).catch(e => console.error('[mailer] confirmation async error:', e.message));
  } else {
    console.warn('[spoxhub] Mailer nicht eingerichtet — Kunde bekommt keine Bestätigungsmail');
  }

  if (state.sessionId) {
    analytics.markCheckoutConverted(state.sessionId)
      .catch(e => console.warn('[lead] markConverted error:', e.message));
  }

  return { httpCode: 200, body: {
    success: true,
    bookingId,
    message: 'Buchung erfolgreich! Du erhältst in Kürze eine Bestätigung per E-Mail.'
  } };
}

/**
 * Kernlogik einer Buchung — validiert, legt den eTermin-Termin an, persistiert
 * nach Airtable, feuert den n8n-Webhook. Gibt statt res.* ein { httpCode, body }
 * zurück, damit sowohl der /confirm-Endpoint als auch der PayPal-Capture-Handler
 * sie aufrufen können.
 *
 * @param {object} state — BookingState-Snapshot
 * @param {{ publicBase: string }} opts
 * @returns {Promise<{ httpCode: number, body: object }>}
 */
async function finalizeBooking(state, { publicBase } = {}) {
  // Server-side validation
  if (!state.selectedSlot) {
    return { httpCode: 400, body: { success: false, error: 'Kein Termin gewählt' } };
  }

  if (!state.selectedServices || state.selectedServices.length === 0) {
    return { httpCode: 400, body: { success: false, error: 'Keine Leistungen gewählt' } };
  }

  // Mehrstandort (#16): Standort auflösen (leer = Standard-Standort) und prüfen,
  // ob dort online gebucht werden darf. Danach trägt state.site immer das Kürzel.
  const bookable = checkBookable(state.site, state.locationType);
  if (bookable !== true) {
    return { httpCode: 400, body: { success: false, error: bookable } };
  }
  state.site = resolveSite(state.site).code;

  // Aufbau-Termine sind ausschließlich in der Werkstatt möglich.
  if (state.serviceType === 'aufbau' && state.locationType !== 'werkstatt') {
    return { httpCode: 400, body: {
      success: false,
      error: 'Aufbau-Termine sind nur in der Werkstatt möglich.'
    } };
  }

  const c = state.customer || {};
  if (!c.vorname || !c.name || !c.email || !c.mobil) {
    return { httpCode: 400, body: { success: false, error: 'Kundendaten unvollständig' } };
  }

  // Fahrradmarke ist optional (User kann ohne Marke buchen).
  const b = state.bike || {};

  // Werkstatt-Tagestermin (Abgabetag über SpoxHub): ohne Anzahlung, ohne eTermin.
  if (state.locationType === 'werkstatt' && resolveSite(state.site).dayBooking) {
    return finalizeDropOff(state, { publicBase });
  }

  // Payment validation — either a real PayPal capture OR a valid voucher code.
  // The voucher path skips PayPal entirely (no money flow), but still requires
  // a server-side check so a manipulated frontend can't fake it.
  const p = state.payment || {};
  if (p.method === 'voucher') {
    if (!voucher.isValidVoucher(p.code)) {
      return { httpCode: 400, body: { success: false, error: 'Gutscheincode ungültig.' } };
    }
    // Normalize so downstream code (etermin appattrib, Airtable) treats it
    // identically to a paid deposit. amount kommt aus Konfiguration.
    const voucherAmount = await config.get('DepositAmountEUR', 20);
    state.payment = {
      method: 'voucher',
      code: String(p.code).trim().toUpperCase(),
      amount: voucherAmount,
      status: 'completed'
    };
    state.depositPaid = true;
  } else if (!p.captureId || p.status !== 'completed') {
    return { httpCode: 400, body: { success: false, error: 'Anzahlung fehlt oder nicht bestätigt.' } };
  }

  // ─── Build structured notes ──────────────────────────────────────────────
  const PUBLIC_BASE = publicBase;
  let notes = buildEterminNotes(state, { publicBase: PUBLIC_BASE });

  // DEV-Umgebung: eTermin-Termine deutlich als Testbuchung markieren, damit sie
  // im echten Kalender sofort erkennbar und per cleanup-dev-appointments.js
  // löschbar sind. Greift nur wenn APP_ENV=dev.
  const IS_DEV = (process.env.APP_ENV || 'prod') === 'dev';
  if (IS_DEV) {
    notes = '⚠️ [DEV-TEST] Testbuchung aus der DEV-Umgebung — bitte löschen.\n\n' + notes;
    if (!/^\[DEV-TEST\]/.test(String(c.vorname || ''))) {
      c.vorname = `[DEV-TEST] ${c.vorname || ''}`.trim();
    }
  }

  // Format start/end for eTermin: yyyy-mm-dd HH:MM
  const slot = state.selectedSlot;
  const startDateTime = `${slot.date} ${slot.start}`;
  const endDateTime = `${slot.date} ${slot.end}`;

  // SpoxHub als Buchungs-Backend (Adapter #8) — kein eTermin-Termin.
  if (spoxhub.isEnabled()) {
    return finalizeViaSpoxhub(state, { publicBase: PUBLIC_BASE, notes, startDateTime, endDateTime, isDev: IS_DEV });
  }

  // Try eTermin booking
  if (process.env.ETERMIN_PUBLIC_KEY && process.env.ETERMIN_PRIVATE_KEY) {
    try {
      // Build unique comma-separated list of eTermin service IDs
      const eterminServiceIds = [
        ...new Set((state.selectedServices || [])
          .map(s => s.eterminId)
          .filter(Boolean))
      ];

      // Rabatt-Gutschein (z. B. HERBSTBLITZ26): die Rabatt-Leistung mitbuchen —
      // serverseitig re-validiert (Code gültig UND Bedingung erfüllt).
      const vDisc = state.voucherDiscount && voucher.getDiscountVoucher(state.voucherDiscount.code);
      if (vDisc && vDisc.eterminId) {
        const bereichOk = !vDisc.requiresBereich
          || (state.selectedServices || []).some(s => s.bereich === vDisc.requiresBereich);
        if (bereichOk && !eterminServiceIds.includes(vDisc.eterminId)) {
          eterminServiceIds.push(vDisc.eterminId);
        }
      }

      // Service location: for mobile service, the customer address; otherwise empty
      // (eTermin keeps the calendar's default location for werkstatt).
      const appointmentLocation = buildAppointmentLocation(state);

      // Kalender-Auflösung:
      //   - Reservation hält schon den Slot → der calendarId der Memory-Reservation
      //     ist autoritativ (state.reservation.id + state.reservation.slot.calendarId)
      //   - sonst: slot.calendarId / slot.eligibleCalendarIds / Werkstatt-Default
      const reservationId = state.reservation?.id;
      const liveReservation = reservationId ? reservations.get(reservationId) : null;

      let resolvedCalendarId = liveReservation?.calendarId
        || state.reservation?.slot?.calendarId
        || slot.calendarId;
      if (!resolvedCalendarId && Array.isArray(slot.eligibleCalendarIds) && slot.eligibleCalendarIds.length > 0) {
        const travelTimes = {};
        const geo = state.geoResult?.eligible;
        if (Array.isArray(geo)) {
          for (const e of geo) {
            if (e?.calendarId && Number.isFinite(e?.travelTimeMinutes)) {
              travelTimes[e.calendarId] = e.travelTimeMinutes;
            }
          }
        }
        resolvedCalendarId = await pickLeastBusyFromSet(slot.date, slot.eligibleCalendarIds, { travelTimes });
      }
      if (!resolvedCalendarId) {
        resolvedCalendarId = await pickLeastBusyWorkshopCalendar(slot.date);
        if (!resolvedCalendarId) resolvedCalendarId = await getDefaultCalendarId();
      }

      // Reservation-Status prüfen: wenn der Client eine reservationId mitschickt,
      // muss sie noch leben. Wenn sie abgelaufen ist, prüfen wir den Slot direkt
      // gegen eTermin (großzügig — wenn frei, durchwinken; wenn belegt, 409).
      if (reservationId && !liveReservation) {
        try {
          const duration = state.pricing?.estimatedDurationMinutes || 60;
          const checkCalIds = Array.isArray(slot.eligibleCalendarIds) && slot.eligibleCalendarIds.length > 0
            ? slot.eligibleCalendarIds
            : [resolvedCalendarId];
          const liveResults = await Promise.all(checkCalIds.map(id =>
            etermin.getAvailableSlots(id, slot.date, duration, eterminServiceIds, { customerLocation: state.geoResult?.coords || null }).catch(() => [])
          ));
          const stillAvailable = liveResults.some(slots => slots.some(s => s.start === slot.start));
          if (!stillAvailable) {
            return await refundAwareSlotGone(state, 'Deine Reservierung ist abgelaufen und der Slot wurde inzwischen vergeben. Bitte wähle einen anderen Termin.');
          }
          console.log(`[booking] reservation ${reservationId} expired, but slot is still free — confirming anyway`);
        } catch (e) {
          console.warn('[booking] post-expire revalidation failed:', e.message);
        }
      }

      // Re-validate slot still available — auch wenn KEINE reservationId mitgeschickt
      // wurde (Legacy-Pfad oder voucher-direct). Wenn Reservation lebt, ist der
      // Slot für andere geblockt, dieser Check kann übersprungen werden.
      if (!liveReservation) {
        try {
          const duration = state.pricing?.estimatedDurationMinutes || 60;
          const checkCalIds = Array.isArray(slot.eligibleCalendarIds) && slot.eligibleCalendarIds.length > 0
            ? slot.eligibleCalendarIds
            : [resolvedCalendarId];
          const liveResults = await Promise.all(checkCalIds.map(id =>
            etermin.getAvailableSlots(id, slot.date, duration, eterminServiceIds, { customerLocation: state.geoResult?.coords || null }).catch(() => [])
          ));
          const stillAvailable = liveResults.some(slots => slots.some(s => s.start === slot.start));
          if (!stillAvailable) {
            return await refundAwareSlotGone(state, 'Dieser Termin wurde leider gerade gebucht. Bitte wähle einen anderen.');
          }
        } catch (e) {
          console.warn('[booking] re-validation skipped:', e.message);
        }
      }

      // Erstellt den eTermin-Kundentermin frisch via POST. Kein PUT mehr —
      // damit verschwindet auch der frühere PUT-„Felder werden auf default
      // gesetzt"-Bug und der Verify-Read-Retry-Loop.
      // eTermin-Eigenversand NUR aktiv lassen, wenn wir NICHT selbst mailen.
      // Sobald der Mailer konfiguriert ist (SMTP-Config aus Supabase/Vault), verschickt
      // eTermin keine Bestätigung mehr → keine Doppel-Mail, wir übernehmen sie.
      const ownMail = await mailer.canSend().catch(() => false);
      const result = await etermin.createAppointment({
        calendarId: resolvedCalendarId,
        start: startDateTime, end: endDateTime,
        customer: c, services: eterminServiceIds, notes,
        agbAccepted:        !!state.agbAccepted,
        privacyAccepted:    !!state.privacyAccepted,
        newsletter:         !!state.newsletterOptIn,
        feedbackPermission: !!state.feedbackOptIn,
        bike:               state.bike || {},
        payment:            state.payment || null,
        location:           appointmentLocation,
        sendEmail:          !ownMail
      });

      // Memory-Reservierung freigeben — der eTermin-Termin ist jetzt der echte
      // Slot-Blocker. Idempotent (auch wenn schon abgelaufen).
      if (reservationId) reservations.release(reservationId);

      // Kontakt in eTermin-Kontaktdatenbank sicherstellen — eTermin legt beim
      // Termin-Anlegen KEINEN /contact-Eintrag an, sonst fehlen Neukunden im CRM.
      // Fail-soft: blockiert die Buchung nicht.
      etermin.ensureContact(c)
        .then(r => { if (r.created) console.log(`[etermin] contact created for ${c.email} (cid=${r.cid})`); })
        .catch(e => console.warn('[etermin] ensureContact failed:', e.message));

      // I1: Kontakt → n8n-Webhook → Nextcloud-Adressbuch (`nc-contact-upsert`,
      // CardDAV-Upsert + Merge, idempotent). Feuert bei JEDER Buchung — `telefon`
      // ist der Schlüssel (Pflichtfeld) und Merge hält Adresse/Zweit-Mail aktuell.
      // Adress-Slot immer komplett senden (Slot wird ganz ersetzt). Fail-soft.
      if (c.mobil) {
        const hasAltBilling = !!(c.rechnungStrasse || c.rechnungFirma);
        webhook.postContactWebhook({
          vorname:  c.vorname || '',
          nachname: c.name    || '',
          firma:    c.rechnungFirma || undefined,
          telefon:  c.mobil,
          email:    c.email || undefined,
          ...(c.strasse || c.plz || c.ort
            ? { zuhause: { strasse: c.strasse || '', plz: c.plz || '', ort: c.ort || '' } } : {}),
          ...(hasAltBilling
            ? { rechnung: { strasse: c.rechnungStrasse || '', plz: c.rechnungPlz || '', ort: c.rechnungOrt || '' } } : {})
        }).catch(e => console.warn('[contact-webhook] async error:', e.message));
      }

      const eterminBookingId = result.ID || result.IID;

      // Persist to Airtable (fail-soft; doesn't block response)
      persistBookingToAirtable(state, eterminBookingId, { publicBase: PUBLIC_BASE }).catch(e => console.error('[analytics] async error:', e.message));

      // Sync auto-pause for this calendar+date (fail-soft)
      autoPause.syncAfterBooking(resolvedCalendarId, slot.date)
        .catch(e => console.error('[auto-pause] async error:', e.message));

      // n8n-Webhook mit derselben Payload wie eTermin (URL-encoded Felder als
      // JSON-Map). Fail-soft, blockiert die Buchungsantwort nicht.
      const paidAttrib = process.env.ETERMIN_PAID_APPATTRIB;
      const isPaid = !!(state.payment && (state.payment.captureId || state.payment.status === 'completed' || state.payment.amount));
      const hasAltBilling = !!(c.rechnungStrasse || c.rechnungFirma);
      const billing = hasAltBilling
        ? [c.rechnungFirma, c.rechnungStrasse, `${c.rechnungPlz || ''} ${c.rechnungOrt || ''}`.trim()].filter(Boolean).join(', ')
        : [c.strasse, `${c.plz || ''} ${c.ort || ''}`.trim()].filter(Boolean).join(', ');
      const webhookPayload = {
        calendarid: String(resolvedCalendarId),
        start: startDateTime,
        end: endDateTime,
        firstname: c.vorname || '',
        lastname:  c.name    || '',
        email:     c.email   || '',
        phone:     c.mobil   || '',
        street:    c.strasse || '',
        zip:       c.plz     || '',
        city:      c.ort     || '',
        notes:     notes || '',
        sendemail: '1',
        manualconfirmed: '1',
        sync: '1',
        canceldeadline: '1440',
        ...(appointmentLocation ? { location: appointmentLocation } : {}),
        ...(eterminServiceIds.length ? { services: eterminServiceIds.join(',') } : {}),
        ...(state.agbAccepted        ? { agbaccepted: '1' } : {}),
        ...(state.privacyAccepted    ? { dataprivacyaccepted: '1' } : {}),
        ...(state.newsletterOptIn    ? { newsletter: '1' } : {}),
        ...(state.feedbackOptIn      ? { feedbackpermissionaccepted: '1' } : {}),
        ...(state.bike?.marke        ? { additional1:  state.bike.marke }        : {}),
        ...(state.bike?.modell       ? { additional2:  state.bike.modell }       : {}),
        ...(state.bike?.rahmennummer ? { additional3:  state.bike.rahmennummer } : {}),
        ...(state.bike?.leasing      ? { additional4:  state.bike.leasing }      : {}),
        ...(state.bike?.leasingNr    ? { additional5:  state.bike.leasingNr }    : {}),
        ...(billing                  ? { additional8:  billing }                 : {}),
        ...(state.payment?.orderId   ? { additional9:  state.payment.orderId }   : {}),
        ...(state.bike?.versicherung   ? { additional16: state.bike.versicherung }   : {}),
        ...(state.bike?.versicherungNr ? { additional17: state.bike.versicherungNr } : {}),
        ...(paidAttrib && isPaid     ? { appattrib: String(paidAttrib) }         : {}),
        // Extras, die eTermin nicht im POST-Body hat, aber für n8n nützlich sind:
        eterminBookingId: eterminBookingId || null,
        eterminExternalId: result.ExternalID || null
      };
      webhook.postOrderWebhook(webhookPayload)
        .catch(e => console.error('[webhook] async error:', e.message));

      // Superchat (I2/I3): Kontakt per Telefon matchen/anlegen + Buchung als
      // Notiz an eine Conversation hängen. Fail-soft — blockiert die Buchung nie.
      superchat.syncBooking({
        firstName: c.vorname,
        lastName:  c.name,
        email:     c.email,
        phone:     c.mobil,
        bikeBrand: state.bike?.marke,
        bikeModel: state.bike?.modell,
        street:    c.strasse,   // Home-Anschrift (Kundendaten), nicht Rechnungs-/Service-Ort
        zip:       c.plz,
        city:      c.ort,
        noteContent: `📅 Neue Buchung über spoxhub.io/booking — Termin ${startDateTime}\n\n${notes || ''}`
      }).catch(e => console.error('[superchat] async error:', e.message));

      // I4: Newsletter-Anmeldung → n8n → CleverReach (Empfänger-Upsert). Nur bei
      // aktivem Opt-in. `opt_in:false` → Double-Opt-in (CleverReach bestätigt erst).
      // Fail-soft — blockiert die Buchung nie.
      if (state.newsletterOptIn && c.email) {
        webhook.postNewsletterWebhook({
          email:    c.email,
          vorname:  c.vorname || '',
          nachname: c.name    || '',
          anrede:   c.anrede  || '',
          telefon:  c.mobil   || '',
          opt_in:   false,
          tags:     ['buchung']
        }).catch(e => console.error('[newsletter-webhook] async error:', e.message));
      }

      // Eigene Bestätigungsmail (ersetzt eTermin-Versand). Fail-soft — blockiert
      // die Buchung nie. In DEV geht sie nur an [DEV-TEST]-Buchungen raus.
      if (ownMail) {
        mailer.sendBookingConfirmation({
          to:           c.email,
          bookingId:    eterminBookingId,
          salutation:   c.anrede,
          firstName:    c.vorname,
          lastName:     c.name,
          start:        startDateTime,
          end:          endDateTime,
          locationType: state.locationType,
          locationText: state.locationType === 'werkstatt'
                          ? (process.env.WORKSHOP_ADDRESS || 'In unserer Werkstatt')
                          : (appointmentLocation || state.address || ''),
          services:     (state.pricing?.lineItems || state.selectedServices || [])
                          .map(s => ({ name: s.name, price: s.price, quantity: s.quantity })),
          total:        state.pricing?.total,
          travelFee:    state.pricing?.travelFee,
          depositAmount: state.payment?.amount,
          vehicleLabel: state.vehicleType === 'ebike' ? 'E-Bike' : 'Cargobike',
          bikeBrand:    state.bike?.marke,
          bikeModel:    state.bike?.modell
        }).catch(e => console.error('[mailer] confirmation async error:', e.message));
      }

      // Falls für diese Session ein Abbruch-Lead (AbandonedCheckouts) existiert,
      // auf "converted" setzen — fail-soft, nur Update. (Lead-Capture-Feature.)
      if (state.sessionId) {
        analytics.markCheckoutConverted(state.sessionId)
          .catch(e => console.warn('[lead] markConverted error:', e.message));
      }

      return { httpCode: 200, body: {
        success: true,
        bookingId: eterminBookingId || 'BK-' + Date.now().toString(36).toUpperCase(),
        message: 'Buchung erfolgreich! Du erhältst in Kürze eine Bestätigung per E-Mail.'
      } };
    } catch (err) {
      console.error('eTermin booking error:', err.message);

      // Auto-refund + log failed booking to Airtable (never throws).
      const refund = await handleBookingFailureAfterPayment(state, err.message);

      // Tailor user message based on whether refund actually went through.
      const baseMsg = 'Dein Termin konnte leider nicht erstellt werden';
      let userError;
      if (refund.status === 'refunded') {
        userError = `${baseMsg}. Deine Anzahlung wurde automatisch zurückerstattet — sie sollte in 1–3 Werktagen auf deinem PayPal-Konto eingehen. Bitte versuche es noch einmal oder kontaktiere uns telefonisch.`;
      } else if (refund.status === 'failed') {
        userError = `${baseMsg}. Wir konnten deine Anzahlung nicht automatisch zurückerstatten und haben deinen Vorgang notiert — wir melden uns innerhalb eines Werktags telefonisch bei dir.`;
      } else {
        userError = `${baseMsg}. Bitte versuche es erneut oder kontaktiere uns telefonisch.`;
      }

      return { httpCode: 500, body: {
        success: false,
        error: userError,
        refundStatus: refund.status
      } };
    }
  }

  // Fallback: Mock booking
  console.log('Mock booking confirmed:', {
    customer: `${c.vorname} ${c.name}`,
    email: c.email,
    bike: `${(state.bike || {}).marke} ${(state.bike || {}).modell}`,
    slot: `${startDateTime} - ${endDateTime}`,
    total: state.pricing?.total
  });

  // Persist to Airtable even in mock mode (useful for testing)
  persistBookingToAirtable(state, null, { publicBase }).catch(e => console.error('[analytics] async error:', e.message));

  return { httpCode: 200, body: {
    success: true,
    bookingId: 'BK-' + Date.now().toString(36).toUpperCase(),
    message: 'Buchung erfolgreich! Du erhältst in Kürze eine Bestätigung per E-Mail.'
  } };
}

// ─── POST /api/booking/confirm ──────────────────────────────────────────────
// Client-Confirm nach erfolgter Anzahlung. Delegiert an die idempotente
// Finalisierung — falls der PayPal-Capture-Handler die Buchung schon angelegt
// hat, kommt hier nur das gecachte Ergebnis zurück (kein Doppel-Termin).
/**
 * GET /api/booking/drop-off-days?year&month&site&services — Werkstatt-Tagestermine:
 * freie Abgabetage eines Monats aus SpoxHub (Tageskapazität je Standort).
 */
router.get('/drop-off-days', async (req, res) => {
  const { year, month } = req.query;
  if (!year || !month) return res.status(400).json({ error: 'Jahr und Monat erforderlich' });
  const site = resolveSite(req.query.site);
  if (!site || !site.dayBooking || checkBookable(site.code, 'werkstatt') !== true) return res.json([]);
  try {
    res.json(await spoxhub.getDropOffDays({
      year, month, site: site.code, items: spoxhub.parseCatalogServices(req.query.services)
    }));
  } catch (err) {
    console.error('[spoxhub] drop-off-days error:', err.message);
    res.status(502).json({ error: 'Freie Tage konnten nicht geladen werden.' });
  }
});

router.post('/confirm', async (req, res) => {
  try {
    const state = req.body;
    const { httpCode, body } = await finalizeBookingIdempotent(state, {
      publicBase: publicBaseFromReq(req)
    });
    res.status(httpCode).json(body);
  } catch (err) {
    console.error('[booking] confirm fatal:', err.message);
    res.status(500).json({ success: false, error: 'Interner Fehler bei der Buchung. Bitte kontaktiere uns telefonisch.' });
  }
});

/**
 * Reserve a slot — IN-MEMORY (lib/reservations.js).
 *
 * Anders als früher legt diese Route KEINEN eTermin-Hold an. Der Slot wird nur
 * im Booking-Tool-Prozess für ~20 Min blockiert (siehe lib/reservations.js).
 * eTermin sieht die Reservierung nicht — erst der /confirm-Pfad legt nach
 * erfolgter Anzahlung den Kundentermin in eTermin an.
 *
 * Verlust bei pm2-Restart ist akzeptabel: betroffene User bekommen beim Confirm
 * eine kontrollierte Fehlermeldung.
 */
router.post('/reserve-slot', async (req, res) => {
  const { slot, serviceIds, geoEligible, sessionId } = req.body || {};
  if (!slot?.date || !slot?.start || !slot?.end) {
    return res.status(400).json({ success: false, error: 'Slot-Daten unvollständig' });
  }

  // SpoxHub: Reservierung ist ein Hold im Buchungskern (blockiert den Slot für alle
  // Kanäle, nicht nur in diesem Prozess). reservationId = hold_id.
  // Mehrstandort (#16): nur an Standorten mit Online-Buchung und angebotener Terminart.
  const bookable = checkBookable(req.body?.site, req.body?.locationType);
  if (bookable !== true) return res.status(400).json({ success: false, error: bookable });

  if (spoxhub.isEnabled()) {
    const { services, locationType, address } = req.body || {};
    const site = resolveSite(req.body?.site).code;
    try {
      const h = await spoxhub.createHold({ slot, items: services, locationType, address, site });
      return res.json({ success: true, reservationId: h.holdId, expiresAt: h.expiresAt, calendarId: null });
    } catch (err) {
      console.error('[spoxhub] hold error:', err.message);
      if (err.status === 409) {
        return res.status(409).json({ success: false, error: 'Dieser Termin ist leider nicht mehr frei. Bitte wähle einen anderen.' });
      }
      return res.status(502).json({ success: false, error: 'Slot konnte nicht reserviert werden. Bitte versuche es erneut.' });
    }
  }

  // Auflösung der konkreten Kalender-ID (gleiche Logik wie bisher):
  //   1. slot.calendarId direkt → genau dieser (Legacy / Single-Cal-Use Case)
  //   2. slot.eligibleCalendarIds → least-busy aus dem Set (Travel-Tie-Breaker)
  //   3. sonst Werkstatt-Default
  let calendarId = null;
  if (slot.calendarId) {
    calendarId = Number(slot.calendarId);
  } else if (Array.isArray(slot.eligibleCalendarIds) && slot.eligibleCalendarIds.length > 0) {
    const travelTimes = {};
    if (Array.isArray(geoEligible)) {
      for (const e of geoEligible) {
        if (e?.calendarId && Number.isFinite(e?.travelTimeMinutes)) {
          travelTimes[e.calendarId] = e.travelTimeMinutes;
        }
      }
    }
    calendarId = await pickLeastBusyFromSet(slot.date, slot.eligibleCalendarIds, { travelTimes });
  } else {
    calendarId = await pickLeastBusyWorkshopCalendar(slot.date);
    if (!calendarId) calendarId = await getDefaultCalendarId();
  }
  if (!calendarId) {
    return res.status(500).json({ success: false, error: 'Kein passender Kalender gefunden.' });
  }

  const services = Array.isArray(serviceIds) ? serviceIds.filter(Boolean) : [];

  try {
    const r = reservations.reserve({
      calendarId,
      date:  slot.date,
      start: slot.start,
      end:   slot.end,
      sessionId: sessionId || null,
      serviceIds: services,
      durationMinutes: slot.durationMinutes || null
    });
    if (!r) {
      return res.status(409).json({
        success: false,
        error: 'Dieser Slot wurde soeben von jemand anderem reserviert. Bitte wähle einen anderen Termin.'
      });
    }
    res.json({
      success: true,
      reservationId: r.id,
      expiresAt:    new Date(r.expiresAt).toISOString(),
      calendarId
    });
  } catch (err) {
    console.error('[booking] reserve-slot error:', err.message);
    res.status(500).json({ success: false, error: 'Slot konnte nicht reserviert werden. Bitte versuche es erneut.' });
  }
});

/**
 * Release a previously held reservation (Memory-Store).
 * Idempotent — kein Fehler wenn die Reservierung schon weg/abgelaufen ist.
 */
router.post('/release-slot', async (req, res) => {
  const { reservationId } = req.body || {};
  if (!reservationId) return res.json({ success: true, released: false });
  if (spoxhub.isEnabled()) {
    return res.json({ success: true, released: await spoxhub.releaseHold(reservationId) });
  }
  const released = reservations.release(reservationId);
  res.json({ success: true, released });
});

// ─── POST /api/booking/lead ─────────────────────────────────────────────────
// Teil-Lead beim Erreichen des Zahlungs-Screens (Checkout-Abbruch-Erfassung +
// Checkout-Diagnose). Upsert per SessionID. Fail-soft: blockiert den Client nie.
router.post('/lead', async (req, res) => {
  try {
    const { sessionId, state = {}, diagnostics } = req.body || {};
    if (!sessionId) return res.status(400).json({ ok: false, error: 'sessionId fehlt' });

    const c = state.customer || {};
    const slot = state.selectedSlot;
    const services = (state.selectedServices || [])
      .map(s => (s.quantity > 1 ? `${s.quantity}× ${s.name}` : s.name)).join(', ');
    const bike = state.bike ? [state.bike.marke, state.bike.modell].filter(Boolean).join(' ') : '';

    const fields = {
      Status:        'reached_payment',
      Vorname:       c.vorname || undefined,
      Nachname:      c.name || undefined,
      Email:         c.email || undefined,
      Mobil:         c.mobil || undefined,
      Strasse:       c.strasse || undefined,
      PLZ:           c.plz || undefined,
      Ort:           c.ort || undefined,
      VehicleType:   state.vehicleType || undefined,
      Bike:          bike || undefined,
      LocationType:  state.locationType || undefined,
      Address:       state.address || undefined,
      Services:      services || undefined,
      EstimatedPrice: state.pricing?.total ?? undefined,
      SelectedSlot:  slot ? `${slot.date}T${slot.start}:00` : undefined,
      VoucherCode:   state.pricing?.voucherDiscount?.code || undefined,
      UserAgent:     diagnostics?.userAgent || undefined,
      Viewport:      diagnostics?.viewport || undefined,
      Diagnostics:   diagnostics ? JSON.stringify(diagnostics, null, 1).slice(0, 9000) : undefined
    };
    Object.keys(fields).forEach(k => fields[k] === undefined && delete fields[k]);

    await analytics.upsertAbandonedCheckout(sessionId, fields);
    res.json({ ok: true });
  } catch (e) {
    console.warn('[lead] upsert error:', e.message);
    res.json({ ok: true }); // fail-soft
  }
});

module.exports = router;
// Für den PayPal-Capture-Handler: serverseitige Buchung direkt nach dem Capture,
// idempotent gegen den späteren Client-/confirm.
module.exports.finalizeBookingIdempotent = finalizeBookingIdempotent;
module.exports.handleBookingFailureAfterPayment = handleBookingFailureAfterPayment;
