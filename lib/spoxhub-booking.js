/**
 * SpoxHub als Buchungs-Backend (Adapter #8) — Ablösung von eTermin.
 *
 * Schalter: BOOKING_BACKEND=spoxhub (Standard: etermin). Dann kommen freie Tage,
 * Slots, Reservierung und Buchung aus der Kunden-API von SpoxHub
 * (`/v1/booking/*`, Kanal-Schlüssel mit Scope booking:write), nicht aus eTermin.
 *
 * ENV:
 *   SPOXHUB_API_URL   Basis-URL der booking-api, z. B. https://api.dev.spoxhub.io
 *   SPOXHUB_API_KEY   Kanal-Schlüssel (Bearer), nie loggen
 *
 * Leistungen: Der Katalog führt Airtable-Datensätze (`rec…`). SpoxHub nennt je
 * Leistung die `airtable_id` (GET /v1/booking/services); daraus entsteht die
 * Zuordnung zur SpoxHub-ID — je Umgebung richtig, ohne Mapping-Datei.
 *
 * Die Funktionen ohne Netzwerk (map*, build*, berlinToIso, …) sind exportiert und
 * in test/spoxhub-booking.test.js abgedeckt.
 */

const TZ = 'Europe/Berlin';
const SERVICE_CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 15000;

class SpoxhubError extends Error {
  constructor(message, { status = 0, code = null } = {}) {
    super(message);
    this.name = 'SpoxhubError';
    this.status = status;
    this.code = code;
  }
}

function backend() {
  return String(process.env.BOOKING_BACKEND || '').trim().toLowerCase() === 'spoxhub' ? 'spoxhub' : 'etermin';
}

function isEnabled() {
  return backend() === 'spoxhub';
}

function isConfigured() {
  return !!(process.env.SPOXHUB_API_URL && process.env.SPOXHUB_API_KEY);
}

// ─── Reine Hilfsfunktionen ─────────────────────────────────────────────────

/** Ort des Termins im SpoxHub-Format; alles Unbekannte zählt als Werkstatt. */
function normalizeLocationType(v) {
  return v === 'mobil' || v === 'anderer_ort' ? v : 'werkstatt';
}

/** Adresse nur außerhalb der Werkstatt mitgeben. */
function placeAddress(locationType, address) {
  if (normalizeLocationType(locationType) === 'werkstatt') return null;
  const a = String(address || '').trim();
  return a || null;
}

/**
 * Katalog-Auswahl → SpoxHub-Leistungen. Gleiche Leistungen werden zusammengezählt.
 * @param {{id: string, quantity?: number}[]} items  id = Airtable-Datensatz
 * @param {Map<string,string>} serviceMap  airtable_id → SpoxHub-UUID
 */
/**
 * Katalogpunkte ohne eigene SpoxHub-Leistung, die als andere Leistung gebucht werden.
 * „Mein Problem ist nicht in der Liste“ → Reparatur-Leistung (WORKSHOP_REPAIR_SERVICE_ID,
 * sonst „Fehlersuche Rad“); den Rest beschreibt der Kunde im Freitext.
 * Ergänzbar per SPOXHUB_SERVICE_ALIASES=recA:recB,recC:recD.
 */
const NOT_LISTED_IDS = ['recIom1bOmDLuoQSu'];

function serviceAliases() {
  const map = new Map(NOT_LISTED_IDS.map(id => [id, require('./sites').repairService().id]));
  for (const pair of String(process.env.SPOXHUB_SERVICE_ALIASES || '').split(',')) {
    const [from, to] = pair.split(':').map(x => (x || '').trim());
    if (from && to) map.set(from, to);
  }
  return map;
}

function toServiceSelections(items, serviceMap) {
  const byId = new Map();
  const unknown = [];
  const aliases = serviceAliases();
  for (const it of items || []) {
    if (!it || !it.id) continue;
    const uuid = serviceMap.get(String(it.id)) || serviceMap.get(aliases.get(String(it.id)) || '');
    if (!uuid) { unknown.push(String(it.id)); continue; }
    const q = Math.max(1, Math.min(99, parseInt(it.quantity, 10) || 1));
    byId.set(uuid, (byId.get(uuid) || 0) + q);
  }
  if (unknown.length) {
    throw new SpoxhubError(`Leistung in SpoxHub nicht online buchbar: ${unknown.join(', ')}`, { code: 'unbekannte_leistung' });
  }
  if (byId.size === 0) throw new SpoxhubError('Keine Leistungen gewählt', { code: 'ungueltig' });
  return [...byId].map(([service_id, quantity]) => ({ service_id, quantity: Math.min(99, quantity) }));
}

/** `services`-Query für SpoxHub: uuid[:menge],… */
function servicesParam(selections) {
  return selections.map(s => (s.quantity > 1 ? `${s.service_id}:${s.quantity}` : s.service_id)).join(',');
}

/** `services`-Query des Frontends (rec[:menge],…) → [{id, quantity}] */
function parseCatalogServices(str) {
  return String(str || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      const [id, q] = s.split(':');
      return { id, quantity: parseInt(q, 10) || 1 };
    });
}

/** Versatz von Europe/Berlin zu UTC in Minuten zum Zeitpunkt `ms`. */
function berlinOffsetMinutes(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date(ms));
  const get = t => Number(parts.find(p => p.type === t).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000);
}

/** Werkstatt-Uhrzeit (YYYY-MM-DD + HH:MM, Europe/Berlin) → ISO in UTC. */
function berlinToIso(date, hhmm) {
  const [y, m, d] = String(date).split('-').map(Number);
  const [h, mi] = String(hhmm).split(':').map(Number);
  if (![y, m, d, h, mi].every(Number.isFinite)) throw new SpoxhubError('Ungültige Zeit', { code: 'ungueltig' });
  const naive = Date.UTC(y, m - 1, d, h, mi);
  let ms = naive - berlinOffsetMinutes(naive) * 60000;
  ms = naive - berlinOffsetMinutes(ms) * 60000; // Umstellungstage
  return new Date(ms).toISOString();
}

/** Erster und letzter Tag eines Monats (month 1–12). */
function monthRange(year, month) {
  const y = Number(year), m = Number(month);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, '0')}` };
}

/** SpoxHub-Tage → Format von /api/etermin/availability */
function mapAvailability(data) {
  return (data && data.days ? data.days : []).map(d => ({
    date: d.date,
    available: !!d.available,
    slotCount: d.slot_count || 0
  }));
}

/** SpoxHub-Slots → Format von /api/etermin/slots (HH:MM in Werkstatt-Zeit) */
function mapSlots(data) {
  return (data && data.slots ? data.slots : []).map(s => ({
    start: s.start_local,
    end: s.end_local,
    label: s.label || `${s.start_local} Uhr`
  }));
}

const VEHICLE = { ebike: 'ebike', cargobike: 'cargobike' };

/**
 * BookingState des Bookingtools → Body für POST /v1/booking/confirm.
 * @param {object} state  Snapshot wie in finalizeBooking (payment schon normalisiert)
 * @param {{holdId: string, selections: object[], description?: string, mediaUrls?: string[], isTest?: boolean}} o
 */
function buildConfirmPayload(state, { holdId, selections, description, mediaUrls = [], isTest = false }) {
  const c = state.customer || {};
  const b = state.bike || {};
  const p = state.payment || {};
  const locationType = normalizeLocationType(state.locationType);
  const nn = v => {
    const s = v == null ? '' : String(v).trim();
    return s || null;
  };
  const home = c.strasse && c.plz && c.ort ? { street: c.strasse, zip: c.plz, city: c.ort } : null;
  const billing = c.rechnungStrasse && c.rechnungPlz && c.rechnungOrt
    ? {
        company: nn(c.rechnungFirma),
        street: c.rechnungStrasse,
        zip: c.rechnungPlz,
        city: c.rechnungOrt,
        attention_of: nn(c.rechnungZHd || c.rechnungZuHanden)
      }
    : null;
  const now = new Date().toISOString();
  const isVoucher = p.method === 'voucher';

  return {
    services: selections,
    site: nn(state.site),
    location_type: locationType,
    address: placeAddress(locationType, state.address),
    express: false,
    hold_id: holdId,
    customer: {
      salutation: nn(c.anrede),
      billing,
      first_name: String(c.vorname || '').trim(),
      last_name: String(c.name || '').trim(),
      email: nn(c.email),
      phone: nn(c.mobil),
      address: home
    },
    bike: {
      make: nn(b.marke),
      model: nn(b.modell),
      color: nn(b.farbe),
      frame_number: nn(b.rahmennummer),
      vehicle_type: VEHICLE[state.vehicleType] || (state.vehicleType ? 'other' : null),
      leasing_provider: nn(b.leasing),
      leasing_contract_number: nn(b.leasingNr),
      insurer_name: nn(b.versicherung),
      insurance_number: nn(b.versicherungNr)
    },
    description: nn(description),
    deposit_paid: isVoucher ? null : (Number(p.amount) || null),
    payment_ref: nn(p.orderId || p.code),
    payment: isVoucher
      ? { provider: 'voucher', voucher_code: nn(p.code), amount: Number(p.amount) || null }
      : { provider: 'paypal', order_id: nn(p.orderId), capture_id: nn(p.captureId), amount: Number(p.amount) || null },
    is_test: !!isTest,
    media_urls: mediaUrls.filter(u => /^https?:\/\//.test(u)).slice(0, 20),
    client_total_gross: Number.isFinite(Number(state.pricing?.total)) ? Number(state.pricing.total) : null,
    consents: {
      terms_at: state.agbAccepted ? now : null,
      privacy_at: state.privacyAccepted ? now : null,
      newsletter_at: state.newsletterOptIn ? now : null,
      feedback_at: state.feedbackOptIn ? now : null
    },
    source: {
      channel: 'bookingtool',
      session_id: nn(state.sessionId),
      app_env: process.env.APP_ENV || 'prod'
    },
    // Kundenmail aus SpoxHub (Spoxhub/spoxhub#1354); dann entfällt die eigene.
    notify_customer: spoxhubMails()
  };
}

// ─── HTTP ──────────────────────────────────────────────────────────────────

async function request(method, path, { query, body, headers } = {}) {
  if (!isConfigured()) throw new SpoxhubError('SpoxHub-Buchung ist nicht eingerichtet (SPOXHUB_API_URL/SPOXHUB_API_KEY)');
  const url = new URL(path, process.env.SPOXHUB_API_URL.replace(/\/?$/, '/'));
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const debug = require('./debug-log');
  const t0 = Date.now();
  const dbg = { channel: 'spoxhub', method, url: url.pathname + url.search, headers, request: body };
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.SPOXHUB_API_KEY}`,
        ...(headers || {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
  } catch (e) {
    debug.record({ ...dbg, ms: Date.now() - t0, error: e.name === 'AbortError' ? 'Timeout' : e.message });
    throw new SpoxhubError(`SpoxHub nicht erreichbar: ${e.name === 'AbortError' ? 'Timeout' : e.message}`);
  } finally {
    clearTimeout(t);
  }
  const json = await res.json().catch(() => null);
  debug.record({ ...dbg, status: res.status, response: json, ms: Date.now() - t0 });
  if (!res.ok || !json || json.ok === false) {
    const err = json && json.error ? json.error : {};
    throw new SpoxhubError(err.message || `SpoxHub antwortet mit ${res.status}`, { status: res.status, code: err.code || null });
  }
  return { status: res.status, data: json.data };
}

let _serviceCache = null; // { at, map }

async function getServiceMap({ fresh = false } = {}) {
  if (!fresh && _serviceCache && Date.now() - _serviceCache.at < SERVICE_CACHE_MS) return _serviceCache.map;
  const { data } = await request('GET', 'v1/booking/services');
  const map = new Map();
  for (const s of data.services || []) {
    if (s.airtable_id) map.set(s.airtable_id, s.id);
  }
  _serviceCache = { at: Date.now(), map };
  return map;
}

/** Auswahl auflösen; bei unbekannter Leistung einmal frisch laden (neu angelegte Leistung). */
async function resolveSelections(items) {
  try {
    return toServiceSelections(items, await getServiceMap());
  } catch (e) {
    if (e.code !== 'unbekannte_leistung') throw e;
    return toServiceSelections(items, await getServiceMap({ fresh: true }));
  }
}

function placeQuery(locationType, site) {
  return { location_type: normalizeLocationType(locationType), ...(site ? { site } : {}) };
}

/** Adresse als Header statt in der URL, damit sie nicht in Zugriffs-Logs landet. */
function placeHeaders(locationType, address) {
  const a = placeAddress(locationType, address);
  return a ? { 'X-Service-Address': encodeURIComponent(a) } : {};
}

async function getMonthAvailability({ year, month, items, locationType, address, site }) {
  const selections = await resolveSelections(items);
  const { from, to } = monthRange(year, month);
  const { data } = await request('GET', 'v1/booking/availability', {
    query: { from, to, services: servicesParam(selections), ...placeQuery(locationType, site) },
    headers: placeHeaders(locationType, address)
  });
  return mapAvailability(data);
}

async function getDaySlots({ date, items, locationType, address, site }) {
  const selections = await resolveSelections(items);
  const { data } = await request('GET', 'v1/booking/slots', {
    query: { date, services: servicesParam(selections), ...placeQuery(locationType, site) },
    headers: placeHeaders(locationType, address)
  });
  return mapSlots(data);
}

/** Slot reservieren → { holdId, expiresAt } */
async function createHold({ slot, items, locationType, address, site }) {
  const selections = await resolveSelections(items);
  const { data } = await request('POST', 'v1/booking/holds', {
    body: {
      services: selections,
      ...placeQuery(locationType, site),
      address: placeAddress(locationType, address),
      express: false,
      start: berlinToIso(slot.date, slot.start),
      end: berlinToIso(slot.date, slot.end)
    }
  });
  return { holdId: data.hold_id, expiresAt: data.expires_at, price: data.price };
}

/** Reservierung freigeben (idempotent, wirft nie). */
async function releaseHold(holdId) {
  if (!holdId) return false;
  try {
    await request('DELETE', `v1/booking/holds/${encodeURIComponent(holdId)}`);
    return true;
  } catch (e) {
    console.warn('[spoxhub] releaseHold failed:', e.message);
    return false;
  }
}

/** Buchung abschließen → SpoxHub-Antwort (order_id, order_number, appointment_id, …) */
async function confirm(payload) {
  const { data } = await request('POST', 'v1/booking/confirm', { body: payload });
  return data;
}

// ─── Werkstatt-Tagestermine (Abgabetag) ──────────────────────────────────
//
// Vertrag (SpoxHub-Seite: Spoxhub/spoxhub#1811):
//   GET  /v1/booking/drop-off-days?site&from&to&services
//        → { site, days: [{ date, available, drop_off_from, drop_off_to, return_from }] }
//   POST /v1/booking/drop-off   Body wie confirm, ohne hold_id, mit `date` und freiwillig
//        `requested_ready_at` (Wunsch-Fertigstellung, wird versucht, nicht zugesagt)
//        → { order_id, order_number, date, return_from, replayed? }
// Keine Uhrzeit, keine Reservierung, keine Anzahlung. Kapazität je Standort und Tag
// rechnet SpoxHub, ebenso die Rückgabe (48 Stunden an Werktagen Mo–Fr, Feiertage beachtet).

/** SpoxHub-Tage → Format der Monatsansicht ([{ date, available, … }]). */
function mapDropOffDays(data) {
  return (data && Array.isArray(data.days) ? data.days : []).map(d => ({
    date: d.date,
    available: !!d.available,
    dropOffFrom: d.drop_off_from || null,
    dropOffTo: d.drop_off_to || null,
    returnFrom: d.return_from || null
  }));
}

/**
 * Wunsch-Fertigstellung des Kunden als "YYYY-MM-DD HH:MM" (Berliner Zeit) oder null. Ohne Uhrzeit
 * gilt das Ende des Abgabezeitraums. Ein Wunsch vor der Abgabe fällt weg: SpoxHub lehnt ihn ab, und
 * daran soll die Buchung nicht scheitern.
 */
function readyWish(state) {
  const slot = (state && state.selectedSlot) || {};
  const w = (state && state.readyWish) || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(w.date || '')) || !slot.date) return null;
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(w.time || '')) ? w.time : (slot.dropOffTo || '18:00');
  const wish = `${w.date} ${time}`;
  return wish > `${slot.date} ${slot.dropOffFrom || '08:00'}` ? wish : null;
}

/** Body für POST /v1/booking/drop-off aus dem BookingState. */
function buildDropOffPayload(state, { selections, description, mediaUrls = [], isTest = false, idempotencyKey = null }) {
  const body = buildConfirmPayload(state, { holdId: null, selections, description, mediaUrls, isTest });
  delete body.hold_id;
  delete body.express;
  body.location_type = 'werkstatt';
  body.address = null;
  body.date = state.selectedSlot && state.selectedSlot.date;
  // Keine Anzahlung bei Werkstatt-Tagesterminen.
  body.deposit_paid = null;
  body.payment_ref = null;
  body.payment = null;
  body.idempotency_key = idempotencyKey;
  const wish = readyWish(state);
  if (wish) body.requested_ready_at = berlinToIso(...wish.split(' '));
  // Tagestermine mailt SpoxHub noch nicht: Die Bestätigung bleibt beim Bookingtool.
  delete body.notify_customer;
  return body;
}

async function getDropOffDays({ year, month, items, site }) {
  // Tageskapazität: Leistungen sind optional (verfeinern nur die Rechnung in SpoxHub).
  const selections = items && items.length ? await resolveSelections(items) : [];
  const { from, to } = monthRange(year, month);
  const { data } = await request('GET', 'v1/booking/drop-off-days', {
    query: { from, to, services: servicesParam(selections), site }
  });
  return mapDropOffDays(data);
}

async function dropOff(payload) {
  const { data } = await request('POST', 'v1/booking/drop-off', { body: payload });
  return data;
}

/** SPOXHUB_MAILS=1: Bestätigungsmail mit Kalenderdatei kommt aus SpoxHub (Spoxhub/spoxhub#1354). */
function spoxhubMails() {
  return process.env.SPOXHUB_MAILS === '1';
}

/**
 * eTermin-Kennungen der Termine, an die SpoxHub selbst erinnert (Spoxhub/spoxhub#1354): Diese lässt
 * scripts/send-reminders.js aus, sonst käme die Erinnerung doppelt (der Termin steht durch den
 * Spiegel auch in eTermin).
 */
function reminderEterminIds(data) {
  const ids = new Set();
  for (const a of (data && data.appointments) || []) {
    if (a && a.etermin_booking_id) ids.add(String(a.etermin_booking_id));
  }
  return ids;
}

async function getSpoxhubReminderIds({ from, to }) {
  const { data } = await request('GET', 'v1/booking/reminders', {
    query: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
  });
  return reminderEterminIds(data);
}

module.exports = {
  SpoxhubError,
  spoxhubMails,
  reminderEterminIds,
  getSpoxhubReminderIds,
  backend,
  isEnabled,
  isConfigured,
  // rein
  normalizeLocationType,
  placeAddress,
  placeQuery,
  toServiceSelections,
  servicesParam,
  parseCatalogServices,
  berlinToIso,
  monthRange,
  mapAvailability,
  mapSlots,
  buildConfirmPayload,
  mapDropOffDays,
  buildDropOffPayload,
  readyWish,
  // Netzwerk
  request,
  resolveSelections,
  getMonthAvailability,
  getDaySlots,
  createHold,
  releaseHold,
  confirm,
  getDropOffDays,
  dropOff,
  _resetCache: () => { _serviceCache = null; }
};
