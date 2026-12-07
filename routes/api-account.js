/**
 * Account-Endpoints (Read-only in Release 1).
 *
 *   GET /api/account/profile  — gibt das Kunden-Profil aus public.customers
 *                               + bicycles + addresses + contact_details
 *                               zurück. Beim ersten Aufruf für einen User
 *                               wird die Profile-Bridge getriggert
 *                               (eTermin/Airtable → Supabase).
 *
 * Future (Release 2): GET /bookings, POST /bookings/:id/cancel
 * Future (post-Release 2): PATCH /profile
 */

const express = require('express');
const router = express.Router();
const { requireAuth } = require('../lib/auth-middleware');
const supabase = require('../lib/supabase');
const bridge = require('../lib/profile-bridge');
const config = require('../lib/config');
const etermin = require('../lib/etermin');
const { performCancel } = require('../lib/booking-cancel');
const mailer = require('../lib/mailer');

const AIRTABLE_BASE_URL = 'https://api.airtable.com/v0';

function escapeFormulaString(s) { return String(s).replace(/'/g, "\\'"); }

async function airtableGet(table, params = '') {
  const token  = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId || !table) return null;
  const url = `${AIRTABLE_BASE_URL}/${baseId}/${table}${params}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`Airtable ${url.split('?')[0]} → ${r.status}`);
  return r.json();
}

async function airtableWrite(method, table, pathOrQuery, body) {
  const token  = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId || !table) throw new Error('Airtable not configured');
  const url = `${AIRTABLE_BASE_URL}/${baseId}/${table}${pathOrQuery || ''}`;
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, typecast: true })
  });
  if (!r.ok) throw new Error(`Airtable ${method} ${url.split('?')[0]} → ${r.status}: ${await r.text()}`);
  return r.json();
}

/**
 * Bestimmt die Airtable-Customer-Record-ID des eingeloggten Users.
 * Priorität: (1) external_booking_id="airtable:recXXX" aus public.customers,
 * (2) Email-Lookup in Airtable Customers, (3) null → keine Bookings.
 */
async function resolveAirtableCustomerId(authUser) {
  const admin = supabase.getAdminClient();
  const { data: cust } = await admin.from('customers')
    .select('external_booking_id').eq('user_id', authUser.id).maybeSingle();
  const ext = cust?.external_booking_id;
  if (ext && ext.startsWith('airtable:')) return ext.slice('airtable:'.length);

  const customersTable = process.env.AIRTABLE_CUSTOMERS_TABLE;
  const email = authUser.email;
  if (!customersTable || !email) return null;
  const filter = `LOWER({Email})='${escapeFormulaString(email.toLowerCase())}'`;
  const params = `?filterByFormula=${encodeURIComponent(filter)}&pageSize=1`;
  const data = await airtableGet(customersTable, params).catch(() => null);
  return data?.records?.[0]?.id || null;
}

router.use(requireAuth);

// ─── GET /api/account/profile ──────────────────────────────────────────────

router.get('/profile', async (req, res) => {
  try {
    const { customer, bicycles, isNew } = await bridge.ensureProfile(req.user);

    // Adressen + Kontaktdaten als Sidecars liefern
    const admin = supabase.getAdminClient();
    const [addrRes, detRes] = await Promise.all([
      admin.from('addresses')
        .select('*')
        .eq('entity_type', 'customer').eq('entity_id', customer.id)
        .order('is_primary', { ascending: false }),
      admin.from('contact_details')
        .select('*')
        .eq('entity_type', 'customer').eq('entity_id', customer.id)
        .order('is_primary', { ascending: false })
    ]);
    const addresses = addrRes.data || [];
    const contacts  = detRes.data || [];

    // Helper: pick first nach type
    const addrByType = t => addresses.find(a => a.address_type === t) || null;
    const ctByType   = t => contacts.find(c => c.detail_type === t) || null;

    // Booking-Tool-State-freundliches Shape (für einfache Vorbefüllung)
    const home    = addrByType('home');
    const billing = addrByType('billing');
    const emailCt = ctByType('email');
    const phoneCt = ctByType('phone');

    res.json({
      customer: {
        id: customer.id,
        firstName: customer.first_name,
        lastName:  customer.last_name,
        externalBookingId: customer.external_booking_id,
        onboardingCompletedAt: customer.onboarding_completed_at || null,
        isNew
      },
      contact: {
        email: emailCt?.value || req.user.email,
        phone: phoneCt?.value || null
      },
      address: home ? {
        street: home.street, plz: home.zip, city: home.city, country: home.country
      } : null,
      billing: billing ? {
        company: billing.company,
        street: billing.street, plz: billing.zip, city: billing.city
      } : null,
      bicycles: (bicycles || []).map(b => ({
        id: b.id,
        marke: b.make,
        modell: b.model,
        farbe: b.color,
        rahmennummer: b.frame_number,
        leasing: b.leasing_provider,
        leasingNr: b.leasing_contract_number,
        versicherung: b.insurer_name,
        versicherungNr: b.insurance_number,
        bidexKlasse: b.bidex_class
      }))
    });
  } catch (err) {
    console.error('[account] profile error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/account/identities ───────────────────────────────────────────
// Liste der verknüpften Auth-Provider für den eingeloggten User.
// Wird vom Frontend genutzt, um „Mit Google verbinden"-Buttons entsprechend
// auf ✓/leer zu setzen.

router.get('/identities', async (req, res) => {
  try {
    const admin = supabase.getAdminClient();
    const { data, error } = await admin.auth.admin.getUserById(req.user.id);
    if (error) throw error;
    const identities = (data?.user?.identities || []).map(i => ({
      provider: i.provider,
      email: i.identity_data?.email || null,
      createdAt: i.created_at
    }));
    const hasPassword = !!data?.user?.encrypted_password
      || identities.some(i => i.provider === 'email');
    res.json({ identities, hasPassword });
  } catch (err) {
    console.error('[account] identities error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/account/complete-onboarding ─────────────────────────────────
// Wird vom Frontend gerufen wenn der User im Willkommens-Modal „Weiter zum
// Buchen" klickt. Setzt onboarding_completed_at auf jetzt — damit das Modal
// beim nächsten Login nicht wieder auftaucht.

router.post('/complete-onboarding', async (req, res) => {
  try {
    const admin = supabase.getAdminClient();
    const now = new Date().toISOString();
    const { error } = await admin.from('customers')
      .update({ onboarding_completed_at: now })
      .eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ ok: true, completedAt: now });
  } catch (err) {
    console.error('[account] complete-onboarding error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/account/bookings ─────────────────────────────────────────────
// Termine des eingeloggten Users aus Airtable Bookings. Gefiltert per
// Airtable-Customer-Rec-ID (resolved via external_booking_id oder Email).

router.get('/bookings', async (req, res) => {
  try {
    const customerRecId = await resolveAirtableCustomerId(req.user);
    const bookingsTable = process.env.AIRTABLE_BOOKINGS_TABLE;
    const cutoffHours = Number(await config.get('StornoCutoffHours')) || 24;
    const cutoffMs = cutoffHours * 3600 * 1000;
    const now = Date.now();

    // ─ Quelle 1: Airtable-Bookings (mit Customer-Verlinkung) ─
    let airtableRecords = [];
    if (customerRecId && bookingsTable) {
      const filter = `FIND('${escapeFormulaString(customerRecId)}', ARRAYJOIN({Customer}))`;
      const sort = '&sort%5B0%5D%5Bfield%5D=SelectedSlot&sort%5B0%5D%5Bdirection%5D=desc';
      const params = `?filterByFormula=${encodeURIComponent(filter)}&pageSize=100${sort}`;
      const data = await airtableGet(bookingsTable, params).catch(err => {
        console.warn('[account] airtable fetch failed:', err.message);
        return null;
      });
      airtableRecords = data?.records || [];
    }

    const airtableBookings = airtableRecords.map(rec => {
      const f = rec.fields || {};
      const slotISO = f.SelectedSlot || null;
      const slotMs = slotISO ? new Date(slotISO).getTime() : null;
      const status = f.Status || null;
      const isFuture = slotMs && slotMs > now;
      const activeStatus = !status || /^(pending|confirmed|paid|booked)$/i.test(status);
      const cancellable = isFuture && activeStatus && (slotMs - now) >= cutoffMs;
      return {
        id: rec.id,
        source: 'airtable',
        bookingRef:      f.BookingRef || null,
        eterminBookingId: f.EterminBookingID ? String(f.EterminBookingID) : null,
        selectedSlot:    slotISO,
        services:        f.Services || null,
        serviceType:     f.ServiceType || null,
        locationType:    f.LocationType || null,
        address:         f.Address || null,
        bikeMake:        (Array.isArray(f['Marke (from Bike)']) ? f['Marke (from Bike)'][0] : f['Marke (from Bike)']) || null,
        bikeModel:       (Array.isArray(f['Modell (from Bike)']) ? f['Modell (from Bike)'][0] : f['Modell (from Bike)']) || null,
        estimatedPrice:  f.EstimatedPrice ?? null,
        depositAmount:   f.DepositAmount ?? null,
        depositPaid:     !!f.DepositPaid,
        status,
        cancellable,
        cancellationReason: f.CancellationReason || null,
        createdAt:       f.CreatedAt || null
      };
    });

    // ─ Quelle 2: eTermin-Termine (Email-Match) — read-only ─
    let eterminEntries = [];
    if (req.user.email) {
      eterminEntries = await etermin.getAppointmentsByEmail(req.user.email).catch(err => {
        console.warn('[account] etermin fetch failed:', err.message);
        return [];
      });
    }

    // Dedup: eTermin-Termine, deren ExternalID/ID bereits als EterminBookingID
    // in einem Airtable-Booking auftaucht, werden übersprungen — der Airtable-
    // Eintrag ist reicher (Preis, Payment, Storno-Log).
    const seenEterminIds = new Set(
      airtableBookings.map(b => b.eterminBookingId).filter(Boolean)
    );
    // Notes-Extraktion für Booking-Tool-Termine (Notes enthält literale "\n"-
    // und "\,"-Escapes, kein echtes Newline). Für manuell in eTermin angelegte
    // Termine ist Notes leer/frei.
    function extractSectionFromNotes(notes, header) {
      if (!notes) return null;
      const norm = String(notes).replace(/\\n/g, '\n').replace(/\\,/g, ',');
      const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`══ ${escaped} ══\\s*\\n([\\s\\S]*?)(?=\\n══ |$)`, 'i');
      const m = norm.match(re);
      return m ? m[1].trim() : null;
    }

    const eterminBookings = [];
    for (const { calendarName, apt } of eterminEntries) {
      const eid = String(apt.ExternalID || apt.ID || '');
      if (eid && seenEterminIds.has(eid)) continue;
      const slotISO = apt.StartDateTimeUTC ? `${apt.StartDateTimeUTC}Z` : null;
      const notes = apt.Notes || '';
      const leistungen = extractSectionFromNotes(notes, 'LEISTUNGEN');
      const services = apt.ServicesText || leistungen || null;
      const addressParts = [apt.Street, [apt.ZIP, apt.Town].filter(Boolean).join(' ')].filter(Boolean);
      eterminBookings.push({
        id: `etermin:${apt.ID}`,
        source: 'etermin',
        bookingRef: null,
        eterminBookingId: apt.ExternalID ? String(apt.ExternalID) : null,
        selectedSlot: slotISO,
        services,
        serviceType: null,
        locationType: null,
        address: addressParts.join(', ') || null,
        bikeMake: apt.Additional1 || null,
        bikeModel: apt.Additional2 || null,
        estimatedPrice: apt.PriceGross != null ? Number(apt.PriceGross) || null : null,
        depositAmount: null,
        depositPaid: false,
        status: null,
        cancellable: false,
        cancellationReason: null,
        createdAt: apt.CreationDate || null,
        calendarName
      });
    }

    // Zusammenführen + nach Datum absteigend sortieren
    const bookings = [...airtableBookings, ...eterminBookings].sort((a, b) => {
      const ta = a.selectedSlot ? new Date(a.selectedSlot).getTime() : 0;
      const tb = b.selectedSlot ? new Date(b.selectedSlot).getTime() : 0;
      return tb - ta;
    });

    res.json({ bookings, customerRecId, cutoffHours });
  } catch (err) {
    console.error('[account] bookings error:', err);
    res.status(500).json({ error: err.message });
  }
});

/** Absage-Mail an den eingeloggten Kunden nach dem Selbst-Storno. */
async function sendCancellationMail(authUser, f, result) {
  if (!authUser?.email) return;
  const { data: cust } = await supabase.getAdminClient().from('customers')
    .select('first_name').eq('user_id', authUser.id).maybeSingle();
  const isWerkstatt = !f.LocationType || f.LocationType === 'werkstatt';
  await mailer.sendBookingCancellation({
    to: authUser.email,
    firstName: cust?.first_name || null,
    slotIso: f.SelectedSlot,
    locationType: f.LocationType || 'werkstatt',
    locationText: isWerkstatt ? (process.env.WORKSHOP_ADDRESS || 'In unserer Werkstatt') : (f.Address || null),
    refund: result?.refund,
    depositAmount: f.DepositAmount
  });
}

// ─── POST /api/account/bookings/:recordId/cancel ───────────────────────────
// Kunde storniert eigenen Termin. Prüft Ownership (Booking muss auf den
// Customer-Record des Users zeigen) und Cutoff (>= StornoCutoffHours in der
// Zukunft). Führt automatischen Refund aus falls PayPalCaptureID vorhanden.

router.post('/bookings/:recordId/cancel', async (req, res) => {
  const { recordId } = req.params;
  const reason = String(req.body?.reason || '').trim() || 'Kunde-Storno';

  try {
    const customerRecId = await resolveAirtableCustomerId(req.user);
    if (!customerRecId) return res.status(403).json({ error: 'no matching customer record' });

    // Ownership + Cutoff
    const bookingsTable = process.env.AIRTABLE_BOOKINGS_TABLE;
    const data = await airtableGet(bookingsTable, `/${encodeURIComponent(recordId)}`);
    const f = data?.fields || {};
    const linkedCustomers = Array.isArray(f.Customer) ? f.Customer : [];
    if (!linkedCustomers.includes(customerRecId)) {
      return res.status(403).json({ error: 'booking not owned by user' });
    }
    const slotMs = f.SelectedSlot ? new Date(f.SelectedSlot).getTime() : 0;
    const cutoffHours = Number(await config.get('StornoCutoffHours')) || 24;
    const cutoffMs = cutoffHours * 3600 * 1000;
    if (!slotMs || (slotMs - Date.now()) < cutoffMs) {
      return res.status(409).json({ error: 'cutoff_exceeded', cutoffHours });
    }
    if (f.Status && !/^(pending|confirmed|paid|booked)$/i.test(f.Status)) {
      return res.status(409).json({ error: 'already_cancelled', status: f.Status });
    }

    const { result } = await performCancel({
      recordId,
      reason,
      refund: true,
      actor: `customer:${req.user.email || req.user.id}`
    });
    res.json({ ok: true, result });

    // Absage-Mail kommt von uns (eTermin löscht ohne Mail). Fail-soft, nach der Antwort.
    sendCancellationMail(req.user, f, result)
      .catch(e => console.warn('[account] cancel mail error:', e.message));
  } catch (err) {
    console.error('[account] cancel error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── DELETE /api/account/identities/:provider ──────────────────────────────
// Entkoppelt einen OAuth-Provider vom Account. Nur zulässig, wenn danach
// noch mindestens eine andere Login-Methode (Passwort oder anderer Provider)
// übrigbleibt.

router.delete('/identities/:provider', async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  if (!['google', 'apple'].includes(provider)) {
    return res.status(400).json({ error: 'unsupported provider' });
  }
  try {
    const admin = supabase.getAdminClient();
    const { data, error } = await admin.auth.admin.getUserById(req.user.id);
    if (error) throw error;
    const identities = data?.user?.identities || [];
    const target = identities.find(i => i.provider === provider);
    if (!target) return res.status(404).json({ error: 'not linked' });

    const hasPassword = !!data?.user?.encrypted_password
      || identities.some(i => i.provider === 'email');
    const otherProviders = identities.filter(i => i.provider !== provider && i.provider !== 'email');
    if (!hasPassword && otherProviders.length === 0) {
      return res.status(409).json({ error: 'last_login_method' });
    }

    // Supabase admin API: unlinkIdentity via low-level DELETE — supabase-js v2
    // exponiert admin.deleteUser aber nicht direkt unlinkIdentity; wir nutzen
    // updateUserById mit identity-filter über die REST-API.
    const url = `${process.env.SUPABASE_URL}/auth/v1/admin/users/${req.user.id}/identities/${target.identity_id}`;
    const r = await fetch(url, {
      method: 'DELETE',
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (!r.ok) {
      const text = await r.text();
      throw new Error(`Supabase unlink ${r.status}: ${text}`);
    }
    res.json({ ok: true, provider });
  } catch (err) {
    console.error('[account] unlink error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── PATCH /api/account/profile ─────────────────────────────────────────────
// Aktualisiert Stammdaten (Name, Adresse, Telefon). Body-Shape:
//   { firstName?, lastName?, phone?, address?: { street, plz, city, country } }
// Airtable-Sync ist fail-soft: gelingt der Sync nicht, bleibt Supabase Truth.

router.patch('/profile', async (req, res) => {
  const admin = supabase.getAdminClient();
  const body = req.body || {};
  try {
    // Customer-Row ensuren (falls noch nie /profile aufgerufen wurde)
    const { customer } = await bridge.ensureProfile(req.user);

    // 1) customers-Row: Name
    const custPatch = {};
    if (typeof body.firstName === 'string') custPatch.first_name = body.firstName.trim() || customer.first_name;
    if (typeof body.lastName  === 'string') custPatch.last_name  = body.lastName.trim();
    if (Object.keys(custPatch).length) {
      const { error } = await admin.from('customers').update(custPatch).eq('id', customer.id);
      if (error) throw new Error(`customers.update: ${error.message}`);
    }

    // 2) address (home): update oder insert
    if (body.address && typeof body.address === 'object') {
      const a = body.address;
      const row = {
        entity_type: 'customer', entity_id: customer.id,
        address_type: 'home', is_primary: true,
        street:  a.street  ?? null,
        zip:     a.plz     ?? a.zip ?? null,
        city:    a.city    ?? null,
        country: a.country ?? 'DE'
      };
      const { data: existing } = await admin.from('addresses')
        .select('id').eq('entity_type', 'customer').eq('entity_id', customer.id)
        .eq('address_type', 'home').limit(1).maybeSingle();
      if (existing?.id) {
        const { error } = await admin.from('addresses').update(row).eq('id', existing.id);
        if (error) throw new Error(`addresses.update: ${error.message}`);
      } else {
        const { error } = await admin.from('addresses').insert(row);
        if (error) throw new Error(`addresses.insert: ${error.message}`);
      }
    }

    // 3) contact_details: phone
    if (typeof body.phone === 'string') {
      const phone = body.phone.trim();
      const { data: existing } = await admin.from('contact_details')
        .select('id').eq('entity_type', 'customer').eq('entity_id', customer.id)
        .eq('detail_type', 'phone').limit(1).maybeSingle();
      if (!phone) {
        if (existing?.id) {
          await admin.from('contact_details').delete().eq('id', existing.id);
        }
      } else {
        if (existing?.id) {
          const { error } = await admin.from('contact_details')
            .update({ value: phone }).eq('id', existing.id);
          if (error) throw new Error(`contact_details.update: ${error.message}`);
        } else {
          const { error } = await admin.from('contact_details').insert({
            entity_type: 'customer', entity_id: customer.id,
            detail_type: 'phone', value: phone, label: 'mobile', is_primary: true
          });
          if (error) throw new Error(`contact_details.insert: ${error.message}`);
        }
      }
    }

    // 4) Airtable-Sync (fail-soft) — nur wenn external_booking_id auf Airtable zeigt
    let airtableSynced = false;
    const ext = customer.external_booking_id;
    if (ext && ext.startsWith('airtable:') && process.env.AIRTABLE_CUSTOMERS_TABLE) {
      const recId = ext.slice('airtable:'.length);
      const fields = {};
      if (body.firstName != null) fields.Vorname = String(body.firstName);
      if (body.lastName  != null) fields.Nachname = String(body.lastName);
      if (body.phone     != null) fields.Mobil = String(body.phone);
      if (body.address) {
        if (body.address.street != null) fields.Strasse = String(body.address.street);
        if ((body.address.plz ?? body.address.zip) != null) fields.PLZ = String(body.address.plz ?? body.address.zip);
        if (body.address.city   != null) fields.Ort = String(body.address.city);
      }
      if (Object.keys(fields).length) {
        try {
          await airtableWrite('PATCH', process.env.AIRTABLE_CUSTOMERS_TABLE, `/${encodeURIComponent(recId)}`, { fields });
          airtableSynced = true;
        } catch (err) {
          console.warn('[account] airtable customer sync failed:', err.message);
        }
      }
    }

    res.json({ ok: true, airtableSynced });
  } catch (err) {
    console.error('[account] profile patch error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── /api/account/bicycles CRUD ─────────────────────────────────────────────

const BIKE_FIELDS = {
  marke:                   'make',
  modell:                  'model',
  farbe:                   'color',
  rahmennummer:            'frame_number',
  leasing:                 'leasing_provider',
  leasingNr:               'leasing_contract_number',
  versicherung:            'insurer_name',
  versicherungNr:          'insurance_number',
  bidexKlasse:             'bidex_class'
};

function bikeToApi(b) {
  return {
    id:              b.id,
    marke:           b.make || null,
    modell:          b.model || null,
    farbe:           b.color || null,
    rahmennummer:    b.frame_number || null,
    leasing:         b.leasing_provider || null,
    leasingNr:       b.leasing_contract_number || null,
    versicherung:    b.insurer_name || null,
    versicherungNr:  b.insurance_number || null,
    bidexKlasse:     b.bidex_class || null,
    externalRef:     b.external_ref || null,
    createdAt:       b.created_at || null
  };
}

function apiToDbBike(body) {
  const out = {};
  for (const [apiKey, dbKey] of Object.entries(BIKE_FIELDS)) {
    if (body[apiKey] !== undefined) {
      const v = body[apiKey];
      out[dbKey] = (v === null || v === '') ? null : String(v);
    }
  }
  return out;
}

router.get('/bicycles', async (req, res) => {
  const admin = supabase.getAdminClient();
  try {
    const { customer } = await bridge.ensureProfile(req.user);
    const { data, error } = await admin.from('bicycles').select('*')
      .eq('customer_id', customer.id).order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ bicycles: (data || []).map(bikeToApi) });
  } catch (err) {
    console.error('[account] bicycles list error:', err);
    res.status(500).json({ error: err.message });
  }
});

async function syncBikeToAirtable(bike, customerRecId) {
  if (!customerRecId || !process.env.AIRTABLE_BIKES_TABLE) return null;
  const fields = {};
  if (bike.make          != null) fields.Marke = bike.make || '';
  if (bike.model         != null) fields.Modell = bike.model || '';
  if (bike.frame_number  != null) fields.Rahmennummer = bike.frame_number || '';
  fields.Customer = [customerRecId];
  const ext = bike.external_ref || '';
  try {
    if (ext.startsWith('airtable:')) {
      const recId = ext.slice('airtable:'.length);
      await airtableWrite('PATCH', process.env.AIRTABLE_BIKES_TABLE, `/${encodeURIComponent(recId)}`, { fields });
      return `airtable:${recId}`;
    } else {
      const created = await airtableWrite('POST', process.env.AIRTABLE_BIKES_TABLE, '', { fields });
      return created?.id ? `airtable:${created.id}` : null;
    }
  } catch (err) {
    console.warn('[account] airtable bike sync failed:', err.message);
    return null;
  }
}

router.post('/bicycles', async (req, res) => {
  const admin = supabase.getAdminClient();
  try {
    const { customer } = await bridge.ensureProfile(req.user);
    const patch = apiToDbBike(req.body || {});
    if (!patch.make && !patch.model) return res.status(400).json({ error: 'marke or modell required' });
    patch.customer_id = customer.id;

    const { data: created, error } = await admin.from('bicycles').insert(patch).select('*').single();
    if (error) throw error;

    // Airtable-Sync fail-soft
    const customerRecId = await resolveAirtableCustomerId(req.user).catch(() => null);
    const newExt = await syncBikeToAirtable(created, customerRecId);
    if (newExt && newExt !== created.external_ref) {
      const { data: updated } = await admin.from('bicycles').update({ external_ref: newExt })
        .eq('id', created.id).select('*').single();
      return res.json({ bicycle: bikeToApi(updated || created) });
    }
    res.json({ bicycle: bikeToApi(created) });
  } catch (err) {
    console.error('[account] bicycle create error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.patch('/bicycles/:id', async (req, res) => {
  const admin = supabase.getAdminClient();
  try {
    const { customer } = await bridge.ensureProfile(req.user);
    const patch = apiToDbBike(req.body || {});
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'no fields to update' });

    // Ownership-Check
    const { data: existing } = await admin.from('bicycles')
      .select('*').eq('id', req.params.id).eq('customer_id', customer.id).maybeSingle();
    if (!existing) return res.status(404).json({ error: 'not found' });

    const { data: updated, error } = await admin.from('bicycles').update(patch)
      .eq('id', existing.id).select('*').single();
    if (error) throw error;

    // Airtable-Sync
    const customerRecId = await resolveAirtableCustomerId(req.user).catch(() => null);
    const newExt = await syncBikeToAirtable(updated, customerRecId);
    if (newExt && newExt !== updated.external_ref) {
      const { data: finalRow } = await admin.from('bicycles').update({ external_ref: newExt })
        .eq('id', updated.id).select('*').single();
      return res.json({ bicycle: bikeToApi(finalRow || updated) });
    }
    res.json({ bicycle: bikeToApi(updated) });
  } catch (err) {
    console.error('[account] bicycle patch error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/bicycles/:id', async (req, res) => {
  const admin = supabase.getAdminClient();
  try {
    const { customer } = await bridge.ensureProfile(req.user);
    const { data: existing } = await admin.from('bicycles')
      .select('*').eq('id', req.params.id).eq('customer_id', customer.id).maybeSingle();
    if (!existing) return res.status(404).json({ error: 'not found' });

    const { error } = await admin.from('bicycles').delete().eq('id', existing.id);
    if (error) throw error;

    // Airtable: nur Customer-Link entfernen, Bike-Record erhalten (Historie).
    const ext = existing.external_ref || '';
    if (ext.startsWith('airtable:') && process.env.AIRTABLE_BIKES_TABLE) {
      try {
        await airtableWrite('PATCH', process.env.AIRTABLE_BIKES_TABLE,
          `/${encodeURIComponent(ext.slice('airtable:'.length))}`, { fields: { Customer: [] } });
      } catch (err) {
        console.warn('[account] airtable bike unlink failed:', err.message);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[account] bicycle delete error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
