#!/usr/bin/env node
/**
 * fetch-plz-overlay.js
 *
 * Holt PLZ-Grenzen (OpenStreetMap via Overpass) für eine Bounding-Box und
 * schreibt public/data/plz-region.geojson — MultiLineString-Grenzen + PLZ-
 * Label-Koordinaten. Wird vom Admin-Karten-Overlay ("PLZ-Grenzen anzeigen")
 * geladen. Region-gefiltert, damit die Datei klein/schnell bleibt.
 *
 *   node scripts/fetch-plz-overlay.js                 # Default: Großraum Hamburg
 *   node scripts/fetch-plz-overlay.js 53.3 9.5 53.9 10.5   # south west north east
 *
 * Hinweis: Overpass verlangt einen User-Agent, sonst 406.
 */

const fs = require('fs');
const path = require('path');

const argNums = process.argv.slice(2).map(Number).filter(Number.isFinite);
const [s, w, n, e] = argNums.length === 4 ? argNums : [53.3, 9.5, 53.9, 10.5];
const query = `[out:json][timeout:120];(relation["boundary"="postal_code"](${s},${w},${n},${e}););out geom;`;

(async () => {
  const r = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'User-Agent': 'radblitz-booking/1.0 (admin map)', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(query)
  });
  if (!r.ok) throw new Error(`Overpass HTTP ${r.status}`);
  const d = await r.json();

  const features = [];
  for (const el of d.elements || []) {
    if (el.type !== 'relation' || !el.tags || !el.tags.postal_code) continue;
    const plz = el.tags.postal_code;
    const lines = []; let sl = 0, sg = 0, cnt = 0;
    for (const m of (el.members || [])) {
      if (m.type !== 'way' || !Array.isArray(m.geometry)) continue;
      if (m.role && m.role !== 'outer') continue;
      const coords = m.geometry.map(p => { sl += p.lat; sg += p.lon; cnt++; return [+p.lon.toFixed(5), +p.lat.toFixed(5)]; });
      if (coords.length >= 2) lines.push(coords);
    }
    if (!lines.length || !cnt) continue;
    features.push({
      type: 'Feature',
      properties: { plz, labelLat: +(sl / cnt).toFixed(5), labelLng: +(sg / cnt).toFixed(5) },
      geometry: { type: 'MultiLineString', coordinates: lines }
    });
  }

  const out = path.join(__dirname, '..', 'public', 'data', 'plz-region.geojson');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ type: 'FeatureCollection', features }));
  console.log(`PLZ-Features: ${features.length} → ${out} (${Math.round(fs.statSync(out).size / 1024)} KB)`);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
