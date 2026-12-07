/**
 * Zonen-Prototyp — Flächen-Layer.
 *
 * Reichert die vom Fahrzeit-Generator erzeugten PLZ (out/plz-fahrzeiten.json)
 * mit echten 5-stelligen PLZ-Polygonen (OSM, via JacobPoulsen00/de-plz-geojson)
 * an und schreibt ein gefiltertes GeoJSON für die Karte:
 *   out/zonen-plz.geojson    (reines GeoJSON)
 *   out/zonen-flaechen.js    (window.PLZ_FLAECHEN = {...} — ohne Server ladbar)
 *
 * Feature-Properties: plz, driveMinutes, within20km, bereitsAbgedeckt, distanceKm,
 *                     einwohner (falls schon vorhanden, sonst null).
 *
 * Braucht kein TomTom — läuft lokal. Aufruf:
 *   cd bookingTool && node scripts/zonen/build-plz-flaechen.js
 */

const path = require('path');
const fs = require('fs');

const OUT_DIR = path.join(__dirname, 'out');
const FAHRZEIT_JSON = path.join(OUT_DIR, 'plz-fahrzeiten.json');
const POLY_CACHE = path.join(OUT_DIR, 'postleitzahlen.json');
const POLY_URL =
  'https://raw.githubusercontent.com/JacobPoulsen00/de-plz-geojson/main/DATA/postleitzahlen.json';
const EINW_CACHE = path.join(OUT_DIR, 'plz_einwohner.csv');
const EINW_URL =
  'https://raw.githubusercontent.com/stefan-m-lenz/dePlzMap/master/preprocessing/data/plz_einwohner.csv';

/**
 * Vier Zonen:
 *   gruen  = Stadtgebiet Hamburg (Ort = "Hamburg")
 *   gelb   = ≤ 60 Min Fahrzeit
 *   orange = ≤ 90 Min Fahrzeit
 *   rot    = > 90 Min
 *   null   = keine Route/Daten (z.B. Inseln)
 */
function zoneFor({ ort, driveMinutes, bereitsAbgedeckt }) {
  if (ort === 'Hamburg') return 'gruen';
  if (Number.isFinite(driveMinutes)) {
    if (driveMinutes <= 60) return 'gelb';
    if (driveMinutes <= 90) return 'orange';
    return 'rot';
  }
  if (bereitsAbgedeckt) return 'gelb'; // stadtnah abgedeckt, aber kein HH-Ort
  return null;
}

async function loadPolygons() {
  if (!fs.existsSync(POLY_CACHE)) {
    console.log(`↓ Lade PLZ-Polygone von ${POLY_URL}`);
    const r = await fetch(POLY_URL);
    if (!r.ok) throw new Error(`Polygon-Download fehlgeschlagen: HTTP ${r.status}`);
    fs.writeFileSync(POLY_CACHE, await r.text());
  }
  const gj = JSON.parse(fs.readFileSync(POLY_CACHE, 'utf8'));
  const byPlz = new Map();
  for (const f of gj.features || []) {
    const plz = f.properties && (f.properties.postcode || f.properties.plz);
    if (plz) byPlz.set(String(plz), f.geometry);
  }
  return byPlz;
}

/** plz → { einwohner, ort, qkm } aus plz_einwohner.csv (Spalten: plz,note,einwohner,qkm,lat,lon). */
async function loadEinwohner() {
  if (!fs.existsSync(EINW_CACHE)) {
    console.log(`↓ Lade Einwohnerzahlen von ${EINW_URL}`);
    const r = await fetch(EINW_URL);
    if (!r.ok) throw new Error(`Einwohner-CSV Download fehlgeschlagen: HTTP ${r.status}`);
    fs.writeFileSync(EINW_CACHE, await r.text());
  }
  const lines = fs.readFileSync(EINW_CACHE, 'utf8').trim().split('\n').slice(1);
  const byPlz = new Map();
  for (const line of lines) {
    const c = line.split(',');
    const plz = c[0] && c[0].trim();
    if (!plz) continue;
    const einwohner = parseInt(c[2], 10);
    const qkm = parseFloat(c[3]);
    const ort = (c[1] || '').replace(/^\d{5}\s*/, '').trim() || null; // "PLZ Ort" → Ort
    byPlz.set(plz, {
      einwohner: Number.isFinite(einwohner) ? einwohner : null,
      ort,
      qkm: Number.isFinite(qkm) ? Math.round(qkm * 100) / 100 : null
    });
  }
  return byPlz;
}

async function main() {
  if (!fs.existsSync(FAHRZEIT_JSON)) {
    console.error('✗ out/plz-fahrzeiten.json fehlt — erst build-plz-fahrzeiten.js laufen lassen.');
    process.exit(1);
  }
  const payload = JSON.parse(fs.readFileSync(FAHRZEIT_JSON, 'utf8'));
  const polys = await loadPolygons();
  const einw = await loadEinwohner();

  const features = [];
  let missing = 0, missingEinw = 0;
  for (const p of payload.plz) {
    const geometry = polys.get(p.plz);
    if (!geometry) { missing++; continue; }
    const e = einw.get(p.plz) || {};
    if (!Number.isFinite(e.einwohner)) missingEinw++;
    features.push({
      type: 'Feature',
      geometry,
      properties: {
        plz: p.plz,
        ort: e.ort ?? null,
        zone: zoneFor({ ort: e.ort, driveMinutes: p.driveMinutes, bereitsAbgedeckt: p.bereitsAbgedeckt }),
        driveMinutes: p.driveMinutes,
        within20km: p.within20km,
        bereitsAbgedeckt: p.bereitsAbgedeckt,
        distanceKm: p.distanceKm,
        einwohner: Number.isFinite(e.einwohner) ? e.einwohner : null,
        qkm: e.qkm ?? null
      }
    });
  }

  const fc = {
    type: 'FeatureCollection',
    meta: { werkstatt: payload.werkstatt, generatedAt: payload.generatedAt, radii: payload.radii },
    features
  };
  fs.writeFileSync(path.join(OUT_DIR, 'zonen-plz.geojson'), JSON.stringify(fc));
  fs.writeFileSync(path.join(OUT_DIR, 'zonen-flaechen.js'), 'window.PLZ_FLAECHEN = ' + JSON.stringify(fc) + ';\n');

  const einwSumme = features.reduce((s, f) => s + (f.properties.einwohner || 0), 0);
  const zTally = {};
  for (const f of features) { const z = f.properties.zone || 'keine'; zTally[z] = (zTally[z] || 0) + 1; }
  console.log(`✓ ${features.length} PLZ-Flächen geschrieben (${missing} ohne Polygon → Marker-Fallback, ${missingEinw} ohne Einwohnerzahl).`);
  console.log(`  Zonen: grün ${zTally.gruen || 0} · gelb ${zTally.gelb || 0} · orange ${zTally.orange || 0} · rot ${zTally.rot || 0} · keine ${zTally.keine || 0}`);
  console.log(`  Einwohner gesamt in den Flächen: ${einwSumme.toLocaleString('de-DE')}`);
  console.log(`  → out/zonen-plz.geojson + out/zonen-flaechen.js`);
}

main().catch((e) => { console.error('✗ Fehler:', e.message); process.exit(1); });
