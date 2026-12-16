/**
 * Standorte (Mehrstandortfähigkeit, #16) — erste Auswahl im Buchungsablauf.
 *
 * Quelle: data/sites.json. Je Standort: code (= Standort-Kürzel in SpoxHub, Parameter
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
      subtitle: s.subtitle ? String(s.subtitle) : ''
    });
  }
  if (out.length && !out.some(s => s.default)) out[0].default = true;
  return out;
}

let _cache = null;

function loadSites() {
  if (_cache) return _cache;
  try {
    _cache = normalizeSites(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (e) {
    console.error('[sites] data/sites.json nicht lesbar:', e.message);
    _cache = normalizeSites({ sites: [{ code: 'hamburg', name: 'Hamburg', default: true }] });
  }
  return _cache;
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

module.exports = { loadSites, normalizeSites, defaultSite, resolveSite, checkBookable, _reset: () => { _cache = null; } };
