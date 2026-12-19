/**
 * Standorte (Mehrstandortfähigkeit, #16) — erste Auswahl im Buchungsablauf.
 *
 * Quelle: SpoxHub (GET /v1/booking/sites), Rückfall data/sites.json. Je Standort: code (= Standort-Kürzel in SpoxHub, Parameter
 * `site`), Anzeigename, ob dort online gebucht werden kann, welche Orte angeboten werden
 * (werkstatt / mobil / anderer_ort) und die Werkstattadresse.
 *
 * Eine Buchung ohne Standort zählt als Standard-Standort (Hamburg), damit alte
 * Sitzungen und eingebettete Formulare ohne Standortwahl weiter funktionieren.
 */

const path = require('path');
const fs = require('fs');

const FILE = path.join(__dirname, '..', 'data', 'sites.json');
const MODES = ['werkstatt', 'mobil', 'anderer_ort'];

/**
 * Werkstatt als Tagestermin über SpoxHub (Abgabetag, keine Uhrzeit, keine Anzahlung).
 * Schalter WORKSHOP_DAY_BOOKING=1, braucht SPOXHUB_API_URL + SPOXHUB_API_KEY.
 */
function dayBookingEnabled() {
  return ['1', 'true', 'ja'].includes(String(process.env.WORKSHOP_DAY_BOOKING || '').trim().toLowerCase())
    && !!(process.env.SPOXHUB_API_URL && process.env.SPOXHUB_API_KEY);
}

/** Rohdaten → bereinigte Liste. Exportiert für Tests. */
function normalizeSites(raw) {
  const list = Array.isArray(raw?.sites) ? raw.sites : [];
  const out = [];
  for (const s of list) {
    const code = String(s?.code || '').trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(code) || out.some(o => o.code === code)) continue;
    out.push({
      code,
      name: String(s.name || code),
      default: !!s.default,
      onlineBooking: s.onlineBooking !== false,
      modes: (Array.isArray(s.modes) ? s.modes : MODES).filter(m => MODES.includes(m)),
      workshopAddress: s.workshopAddress ? String(s.workshopAddress) : null,
      subtitle: s.subtitle ? String(s.subtitle) : '',
      // Standort ohne eTermin-Kalender: online nur mit Tagesterminen über SpoxHub.
      needsDayBooking: !!s.needsDayBooking
    });
  }
  if (out.length && !out.some(s => s.default)) out[0].default = true;
  return out;
}

let _fileSites = null;
let _remote = null; // { at, sites } aus SpoxHub
let _refreshing = null;
const REMOTE_MS = 5 * 60 * 1000;

function fileSites() {
  if (_fileSites) return _fileSites;
  try {
    _fileSites = normalizeSites(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (e) {
    console.error('[sites] data/sites.json nicht lesbar:', e.message);
    _fileSites = normalizeSites({ sites: [{ code: 'hamburg', name: 'Hamburg', default: true }] });
  }
  return _fileSites;
}

/** SpoxHub-Antwort (GET /v1/booking/sites) → Rohformat von data/sites.json. Exportiert für Tests. */
function fromSpoxhub(data) {
  if (!data || !Array.isArray(data.sites) || data.sites.length === 0) return null;
  return normalizeSites({
    sites: data.sites.map(s => ({
      code: s.code,
      name: s.name,
      default: !!s.is_default,
      onlineBooking: !!s.online_booking,
      modes: s.modes,
      workshopAddress: s.workshop_address,
      subtitle: s.subtitle
    }))
  });
}

/** Standorte aus SpoxHub nachladen (Hintergrund, wirft nie). */
function refresh() {
  if (_refreshing) return _refreshing;
  // Standorte aus SpoxHub, sobald dort gebucht wird oder Stammdaten von dort kommen:
  // sonst zeigt die Stadtwahl Standorte, die SpoxHub nicht (mehr) online anbietet.
  const masterdata = require('./spoxhub-masterdata');
  const booking = require('./spoxhub-booking');
  if (!masterdata.isEnabled() && !(booking.isEnabled() && booking.isConfigured())) return Promise.resolve();
  _refreshing = (async () => {
    try {
      const { data } = await require('./spoxhub-booking').request('GET', 'v1/booking/sites');
      const sites = fromSpoxhub(data);
      _remote = { at: Date.now(), sites: sites && sites.length ? sites : (_remote && _remote.sites) };
    } catch (e) {
      if (e.status !== 404) console.warn('[sites] SpoxHub:', e.message);
      _remote = { at: Date.now(), sites: _remote && _remote.sites };
    } finally {
      _refreshing = null;
    }
  })();
  return _refreshing;
}

/**
 * Standorte. Quelle ist SpoxHub (BOOKING_BACKEND=spoxhub oder SPOXHUB_MASTERDATA=1, GET /v1/booking/sites),
 * Rückfall data/sites.json. Synchron, weil die Seite die Liste serverseitig rendert:
 * der SpoxHub-Stand wird alle 5 Minuten im Hintergrund nachgeladen.
 */
function loadSites() {
  if (!_remote || Date.now() - _remote.at > REMOTE_MS) refresh();
  return withDayBooking((_remote && _remote.sites) || fileSites(), dayBookingEnabled());
}

/** Tagestermin-Schalter einrechnen. Exportiert für Tests. */
function withDayBooking(sites, on) {
  return sites.map(s => ({
    ...s,
    dayBooking: on && s.modes.includes('werkstatt'),
    onlineBooking: s.onlineBooking && (on || !s.needsDayBooking)
  }));
}

function defaultSite(sites = loadSites()) {
  return sites.find(s => s.default) || sites[0] || null;
}

/** Kürzel → Standort; leer = Standard-Standort; unbekannt = null. */
function resolveSite(code, sites = loadSites()) {
  const c = String(code || '').trim().toLowerCase();
  if (!c) return defaultSite(sites);
  return sites.find(s => s.code === c) || null;
}

/**
 * Darf an diesem Standort mit diesem Ort online gebucht werden?
 * @returns {true|string} true oder deutsche Fehlermeldung
 */
function checkBookable(code, locationType, sites = loadSites()) {
  const site = resolveSite(code, sites);
  if (!site) return 'Unbekannter Standort';
  if (!site.onlineBooking) return `In ${site.name} kannst du noch nicht online buchen.`;
  const lt = locationType === 'mobil' || locationType === 'anderer_ort' ? locationType : 'werkstatt';
  if (!site.modes.includes(lt)) return `Diese Terminart gibt es in ${site.name} nicht.`;
  return true;
}

/**
 * Leistung, die eine Werkstatt-Reparatur ohne Detailangabe bucht (Airtable-ID aus der
 * Preisliste). Gedacht: eigene Leistung „Reparatur“, 5 AW, „ab“-Preis (Jonas 17.12.) –
 * die wird dann aus dem normalen Reparatur-Katalog ausgeblendet. Ohne Variable:
 * Rückfall „Fehlersuche Rad“, die im Katalog sichtbar bleibt.
 */
const REPAIR_FALLBACK_ID = 'recGXP2gtaUdTgemm';

function repairService() {
  const own = String(process.env.WORKSHOP_REPAIR_SERVICE_ID || '').trim();
  return { id: own || REPAIR_FALLBACK_ID, dedicated: !!own };
}

module.exports = { repairService, loadSites, refresh, dayBookingEnabled, withDayBooking, normalizeSites, fromSpoxhub, defaultSite, resolveSite, checkBookable, _reset: () => { _fileSites = null; _remote = null; } };
