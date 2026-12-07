/**
 * lib/tomtom.js — Low-Level-Client für die TomTom-APIs.
 *
 * Ersetzt TravelTime (lib/traveltime.js + lib/timemap.js) als Kartendienst.
 * Enthält NUR die rohen API-Aufrufe; die fachlichen Signaturen (geocodeAddress,
 * checkReachabilityFrom, getIsochrone) bleiben in traveltime.js/timemap.js
 * erhalten und rufen hier durch — so bleiben die Aufrufer unverändert.
 *
 * Genutzte Endpunkte (alle Free-Tier-fähig):
 *   - Search/Geocoding:      GET /search/2/geocode/{addr}.json
 *   - Routing (Fahrzeit):    GET /routing/1/calculateRoute/{a}:{b}/json?departAt=…&traffic=true
 *   - Reachable Range:       GET /routing/1/calculateReachableRange/{lat},{lon}/json
 *   - Map-Tiles (nur Client): https://api.tomtom.com/map/1/tile/basic/main/{z}/{x}/{y}.png
 *
 * Alle Routing-/Geocoding-Calls laufen serverseitig (Key bleibt im Server).
 * Für Tiles gibt es einen separaten, öffentlichen Key (TOMTOM_TILE_KEY),
 * sonst Fallback auf den Hauptkey.
 */

const TOMTOM_BASE = 'https://api.tomtom.com';
const TIMEOUT_MS = 10_000;

// ── Free-Tier-Monitoring: einfacher Tages-Zähler pro API-Kategorie ──────────
// In-Memory (reset bei Prozess-Neustart). Reicht, um dem 2.500/Tag-Limit
// nicht blind entgegenzulaufen. getCallStats() für ein Admin-/Log-Readout.
const _calls = { day: null, geocode: 0, route: 0, reachableRange: 0 };
function bump(kind) {
  const today = new Date().toISOString().slice(0, 10);
  if (_calls.day !== today) { _calls.day = today; _calls.geocode = _calls.route = _calls.reachableRange = 0; }
  _calls[kind] = (_calls[kind] || 0) + 1;
}
function getCallStats() { return { ..._calls }; }

function apiKey() {
  const k = process.env.TOMTOM_API_KEY;
  if (!k) throw new Error('TOMTOM_API_KEY not configured');
  return k;
}

/**
 * fetch mit Timeout (AbortController) + 1 Retry bei 5xx / Netzfehler.
 */
async function ttFetch(url, { kind } = {}) {
  // Der TomTom-Key kann eine Referer-Allowlist haben (dann liefern serverseitige
  // Calls ohne passenden Referer 403 „InvalidReferer"). TOMTOM_REFERER setzt
  // einen erlaubten Referer. Ideal wäre ein unbeschränkter Server-Key —
  // dann bleibt TOMTOM_REFERER leer und es wird kein Header gesendet.
  const referer = process.env.TOMTOM_REFERER || '';
  const headers = referer ? { Referer: referer } : undefined;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers });
      clearTimeout(t);
      if (res.ok) {
        if (kind) bump(kind);
        return res.json();
      }
      // 4xx → nicht retrien (Client-Fehler); 5xx → einmal wiederholen
      const body = await res.text().catch(() => '');
      const err = new Error(`TomTom ${kind || ''} → ${res.status}: ${body.slice(0, 200)}`);
      err.status = res.status;
      if (res.status < 500 || attempt === 1) throw err;
      lastErr = err;
    } catch (e) {
      clearTimeout(t);
      if (attempt === 1) throw e;
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 300)); // kurzer Backoff vor Retry
  }
  throw lastErr;
}

// ── 1) Geocoding ────────────────────────────────────────────────────────────
/**
 * Adresse → { lat, lng, label } oder null.
 * @param {string} address
 * @param {{ countrySet?: string }} [opts]
 */
async function geocode(address, { countrySet = 'DE,AT,CH' } = {}) {
  const enc = encodeURIComponent(String(address || '').trim());
  const url = `${TOMTOM_BASE}/search/2/geocode/${enc}.json`
    + `?key=${apiKey()}&countrySet=${encodeURIComponent(countrySet)}&limit=1`;
  const data = await ttFetch(url, { kind: 'geocode' });
  const r = data?.results?.[0];
  if (!r?.position) return null;
  return {
    lat: r.position.lat,
    lng: r.position.lon,
    label: r.address?.freeformAddress || address
  };
}

// ── 2) Fahrzeit mit Abfahrtszeit ─────────────────────────────────────────────
/**
 * Fahrzeit zwischen zwei Punkten zur angegebenen Abfahrtszeit (Verkehrslage).
 * @param {{lat:number,lng:number}} origin
 * @param {{lat:number,lng:number}} dest
 * @param {{ departAt?: Date, traffic?: boolean }} [opts]
 * @returns {Promise<{ travelTimeSeconds:number, trafficDelaySeconds:number }>}
 */
async function calculateRoute(origin, dest, { departAt, traffic = true } = {}) {
  const loc = `${origin.lat},${origin.lng}:${dest.lat},${dest.lng}`;
  const params = new URLSearchParams({
    key: apiKey(),
    travelMode: 'car',
    routeType: 'fastest',
    traffic: traffic ? 'true' : 'false'
  });
  if (departAt instanceof Date && !Number.isNaN(departAt.getTime())) {
    // TomTom erwartet ISO-8601 mit Offset. departAt in der Zukunft → historische
    // Verkehrsmuster; ohne departAt → Live-Verkehr.
    params.set('departAt', departAt.toISOString());
  }
  const url = `${TOMTOM_BASE}/routing/1/calculateRoute/${encodeURIComponent(loc)}/json?${params}`;
  const data = await ttFetch(url, { kind: 'route' });
  const s = data?.routes?.[0]?.summary;
  if (!s) throw new Error('TomTom calculateRoute: keine Route in der Antwort');
  return {
    travelTimeSeconds: s.travelTimeInSeconds,
    trafficDelaySeconds: s.trafficDelayInSeconds || 0
  };
}

// ── 3) Reachable Range (Isochrone) ───────────────────────────────────────────
/**
 * Erreichbarkeitspolygon von einem Startpunkt innerhalb eines Zeitbudgets.
 * @param {{lat:number,lng:number}} origin
 * @param {{ timeBudgetSec:number, departAt?: Date, traffic?: boolean }} opts
 * @returns {Promise<{ boundary: Array<{lat:number,lng:number}> }>}
 */
async function calculateReachableRange(origin, { timeBudgetSec, departAt, traffic = true } = {}) {
  const params = new URLSearchParams({
    key: apiKey(),
    timeBudgetInSec: String(Math.round(timeBudgetSec)),
    travelMode: 'car',
    traffic: traffic ? 'true' : 'false'
  });
  if (departAt instanceof Date && !Number.isNaN(departAt.getTime())) {
    params.set('departAt', departAt.toISOString());
  }
  const url = `${TOMTOM_BASE}/routing/1/calculateReachableRange/${origin.lat},${origin.lng}/json?${params}`;
  const data = await ttFetch(url, { kind: 'reachableRange' });
  const raw = data?.reachableRange?.boundary;
  if (!Array.isArray(raw)) throw new Error('TomTom calculateReachableRange: keine boundary');
  // TomTom liefert [{ latitude, longitude }] → auf {lat,lng} normalisieren.
  const boundary = raw.map(p => ({ lat: p.latitude, lng: p.longitude }));
  return { boundary };
}

// ── 4) Map-Tiles (nur Client-Rendering) ──────────────────────────────────────
/**
 * Tile-URL-Template für MapLibre (raster). Nutzt den öffentlichen Tile-Key.
 */
function tileUrlTemplate() {
  const key = process.env.TOMTOM_TILE_KEY || process.env.TOMTOM_API_KEY || '';
  return `${TOMTOM_BASE}/map/1/tile/basic/main/{z}/{x}/{y}.png?key=${key}`;
}

module.exports = {
  geocode,
  calculateRoute,
  calculateReachableRange,
  tileUrlTemplate,
  getCallStats
};
