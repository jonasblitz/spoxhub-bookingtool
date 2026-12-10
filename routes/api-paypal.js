const express = require('express');
const router = express.Router();
const paypal = require('../lib/paypal');
const config = require('../lib/config');
const bookingRoutes = require('./api-booking');
const reservations = require('../lib/reservations');
const incidentLog = require('../lib/incident-log');

// Ermittelt den WAHREN Capture-Status einer Order, nachdem der Capture-Call
// selbst mit Timeout/Netzfehler/4xx scheiterte. Verhindert „Orphan Captures"
// (Geld eingezogen, aber Server denkt, es sei nichts passiert). Rückgabe:
//   { captured:true, capture }      → Geld IST eingezogen, weiterbuchen
//   { captured:false, orderStatus } → definitiv NICHT kassiert, kein Geld weg
//   { uncertain:true, error }       → Status UNBEKANNT (PayPal nicht erreichbar)
async function resolveCaptureStatus(orderID) {
  try {
    const order = await paypal.getOrder(orderID);
    if (order.status === 'COMPLETED') {
      return { captured: true, capture: paypal.extractCapture(order) };
    }
    return { captured: false, orderStatus: order.status };
  } catch (lookupErr) {
    return { uncertain: true, error: lookupErr.message };
  }
}

// Fallback wenn Airtable nicht erreichbar — Live-Wert in Tabelle Konfiguration.
const DEPOSIT_AMOUNT_FALLBACK_EUR = 20;

function publicBaseFromReq(req) {
  return (process.env.PUBLIC_BASE_URL
    || `${req.protocol}://${req.get('host')}${(req.baseUrl || '').replace(/\/api.*$/, '')}`
  ).replace(/\/$/, '');
}

/**
 * Create PayPal order for deposit (called from browser).
 */
// Baut ein PayPal-payer-Objekt aus den Kundendaten — vorbefüllt das Gast-
// Kartenformular. Defensiv: nur saubere Werte, Telefon best-effort normalisiert.
function buildPayer(c) {
  if (!c || typeof c !== 'object') return null;
  const payer = {};
  const given = String(c.vorname || '').trim().slice(0, 140);
  const surname = String(c.name || '').trim().slice(0, 140);
  if (given || surname) payer.name = { given_name: given || surname, surname: surname || given };
  const email = String(c.email || '').trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) payer.email_address = email.slice(0, 254);
  const plz = String(c.plz || '').trim();
  if (plz) payer.address = { country_code: 'DE', postal_code: plz.slice(0, 20) };
  // Telefon: nur Ziffern, Länder-/Leading-Zero abschneiden. Bei Zweifel weglassen.
  let digits = String(c.mobil || '').replace(/\D/g, '');
  if (digits.startsWith('49')) digits = digits.slice(2);
  digits = digits.replace(/^0+/, '');
  if (digits.length >= 4 && digits.length <= 14) {
    payer.phone = { phone_type: 'MOBILE', phone_number: { national_number: digits } };
  }
  return Object.keys(payer).length ? payer : null;
}

router.post('/create-order', async (req, res) => {
  try {
    // Reservierung über das Bezahlfenster hinweg auffrischen: der Klick auf den
    // PayPal-Button startet die Zahlung — ab hier braucht der Kunde die vollen
    // ~20 Min für Approval + Capture. Ohne dieses Extend läuft eine beim Slot-
    // Picken angelegte Reservierung mitten im Bezahlvorgang ab und der Slot
    // gilt beim Abschluss als „vergeben" (B3, reale Fälle Vennemann/Kelmendi).
    // Kann eine bereits abgelaufene/geswepte Reservierung nicht wiederbeleben.
    const rid = req.body?.reservationId;
    if (rid) {
      const extended = reservations.extend(rid);
      if (!extended) console.warn('[paypal] reservation extend miss (bereits abgelaufen?):', rid);
    }

    const depositEur = await config.get('DepositAmountEUR', DEPOSIT_AMOUNT_FALLBACK_EUR);
    const amount = Number(depositEur).toFixed(2); // PayPal verlangt String mit 2 Nachkommastellen
    const description = 'Anzahlung Fahrrad-Service — wird mit Rechnungsbetrag verrechnet';
    const payer = buildPayer(req.body?.customer);
    try {
      const order = await paypal.createOrder({ amount, description, payer });
      return res.json({ id: order.id });
    } catch (err) {
      // Fallback: PayPal lehnt evtl. ein Prefill-Feld ab → ohne payer erneut,
      // damit die Zahlung nie an der Vorbefüllung scheitert.
      if (payer) {
        const order = await paypal.createOrder({ amount, description });
        console.warn('[paypal] create-order ohne payer wiederholt:', err.message);
        return res.json({ id: order.id });
      }
      throw err;
    }
  } catch (err) {
    console.error('PayPal create-order error:', err.message);
    res.status(500).json({ error: 'Zahlung konnte nicht initialisiert werden.' });
  }
});

/**
 * Capture PayPal order after approval (called from browser).
 */
router.post('/capture-order', async (req, res) => {
  const { orderID, state } = req.body;
  if (!orderID) return res.status(400).json({ error: 'Order ID fehlt' });

  // Pre-Capture-Validierung: NICHT kassieren, wenn die Buchungsdaten unvollständig
  // sind (kein Slot / keine Leistungen). Verhindert „Geld ohne Buchung" an der
  // Wurzel — z.B. wenn der Browser-State zwischenzeitlich geleert wurde.
  const svc = Array.isArray(state?.selectedServices) ? state.selectedServices : [];
  if (!state || typeof state !== 'object' || !state.selectedSlot || svc.length === 0) {
    console.warn('[paypal] capture abgelehnt — Buchungsdaten unvollständig (Slot/Leistungen fehlen)');
    return res.status(400).json({
      error: 'Buchungsdaten unvollständig. Bitte lade die Seite neu und wähle Termin und Leistungen erneut.'
    });
  }

  // ─── 1) Capture — robust gegen Timeout/Netzfehler ────────────────────────
  // captureOrder() hat jetzt Timeout + Idempotenz (PayPal-Request-Id). Schlägt
  // der Call trotzdem fehl, geben wir NICHT blind auf: Wir lesen den WAHREN
  // Status bei PayPal nach. So kann eine bereits kassierte Zahlung nie mehr
  // verwaisen (Orphan-Capture-Vorfall Battermann, Nov 2026).
  let captureId = null;
  let captureAmount = null;
  try {
    const capture = await paypal.captureOrder(orderID);
    const cap = paypal.extractCapture(capture);
    if (capture.status === 'COMPLETED' && cap && cap.status === 'COMPLETED') {
      captureId = cap.id;
      captureAmount = cap.amount;
    } else {
      // Unerwartet: 2xx, aber (noch) nicht completed → Status verbindlich nachlesen.
      const resolved = await resolveCaptureStatus(orderID);
      if (resolved.captured && resolved.capture) {
        captureId = resolved.capture.id; captureAmount = resolved.capture.amount;
      } else if (resolved.uncertain) {
        incidentLog.append({ type: 'capture-uncertain', severity: 'high', orderId: orderID,
          reason: `capture status ${capture.status}, lookup failed`, lookupError: resolved.error,
          state: incidentLog.snapshotState(state) });
        return res.status(502).json({ error: 'Der Zahlungsstatus ist gerade unklar. Falls Geld abgebucht wurde, melden wir uns innerhalb eines Werktags — bitte nicht erneut zahlen.' });
      } else {
        return res.status(400).json({ error: `Zahlung nicht abgeschlossen (Status: ${capture.status}).` });
      }
    }
  } catch (err) {
    // Capture-Call fehlgeschlagen (Timeout/Netz/4xx). Wahren Status nachlesen.
    console.error('[paypal] capture call failed:', err.code || err.status || '', err.message);
    const resolved = await resolveCaptureStatus(orderID);
    if (resolved.captured && resolved.capture) {
      captureId = resolved.capture.id;
      captureAmount = resolved.capture.amount;
      console.warn('[paypal] capture RECOVERED via getOrder nach Fehler:', captureId);
      incidentLog.append({ type: 'capture-recovered', severity: 'info', orderId: orderID,
        captureId, firstError: err.message });
    } else if (resolved.captured) {
      // Order completed, aber Capture-Objekt nicht lesbar → als unsicher behandeln.
      incidentLog.append({ type: 'capture-uncertain', severity: 'high', orderId: orderID,
        reason: 'order COMPLETED but capture not readable', firstError: err.message,
        state: incidentLog.snapshotState(state) });
      return res.status(502).json({ error: 'Der Zahlungsstatus ist gerade unklar. Falls Geld abgebucht wurde, melden wir uns innerhalb eines Werktags — bitte nicht erneut zahlen.' });
    } else if (resolved.uncertain) {
      // Weder Capture noch Lookup erfolgreich → Geld KÖNNTE weg sein. High-sev
      // Incident mit vollem State-Snapshot (rekonstruierbar) + ehrliche Meldung.
      incidentLog.append({ type: 'capture-uncertain', severity: 'high', orderId: orderID,
        firstError: err.message, lookupError: resolved.error,
        state: incidentLog.snapshotState(state) });
      return res.status(502).json({ error: 'Der Zahlungsstatus ist gerade unklar. Falls Geld abgebucht wurde, melden wir uns innerhalb eines Werktags — bitte nicht erneut zahlen.' });
    } else {
      // Order nachweislich NICHT kassiert (noch CREATED/APPROVED) → kein Geld weg.
      return res.status(400).json({ error: 'Zahlung konnte nicht abgeschlossen werden. Bitte versuche es erneut.' });
    }
  }

  // Ab hier gilt: captureId ist gesetzt, das Geld IST eingezogen.
  console.log('PayPal payment captured:', {
    orderId: orderID, captureId, amount: captureAmount, status: 'COMPLETED'
  });

  // ─── 2) Server-seitige Buchung DIREKT nach dem Capture ───────────────────
  // Schützt gegen den iOS-Safari-Fall „Anzahlung eingezogen, aber Termin nicht
  // erstellt": Wenn der Client-Tab nach dem Capture stirbt und den zweiten
  // /confirm-Call nie sendet, legt DIESER Handler den Termin trotzdem an. Der
  // spätere Client-/confirm bekommt über die Idempotenz nur das gecachte Ergebnis.
  let booking = null;
  try {
    state.payment = {
      method: 'paypal',
      orderId: orderID,
      captureId,
      amount: captureAmount != null ? Number(captureAmount) : undefined,
      status: 'completed'
    };
    state.depositPaid = true;
    const result = await bookingRoutes.finalizeBookingIdempotent(state, {
      publicBase: publicBaseFromReq(req)
    });
    booking = result.body;
    // `finalizeBooking` behandelt den „Slot weg nach Anzahlung"-Fall bereits
    // vollständig (Refund + Log) und signalisiert das über `refundStatus`.
    // Nur dann NICHT erneut behandeln — sonst doppelte Failed-Zeile.
    const alreadyHandled = !!(result.body && result.body.refundStatus);
    if (!(result.httpCode === 200 && result.body && result.body.success) && !alreadyHandled) {
      console.warn('[paypal] server-side finalize non-success:', result.httpCode, result.body?.error);
      await bookingRoutes.handleBookingFailureAfterPayment(state, result.body?.error || `finalize ${result.httpCode}`)
        .catch(e => console.error('[paypal] failure-handling error:', e.message));
    }
  } catch (e) {
    console.error('[paypal] server-side finalize failed:', e.message);
    await bookingRoutes.handleBookingFailureAfterPayment(state, e.message)
      .catch(err => console.error('[paypal] failure-handling error:', err.message));
  }

  res.json({ success: true, captureId, orderId: orderID, booking });
});

module.exports = router;
