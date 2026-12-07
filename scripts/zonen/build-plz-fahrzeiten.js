/**
 * Zonen-Prototyp — Generator.
 *
 * Berechnet für alle 5-stelligen PLZ im 125-km-Luftlinien-Umkreis der Werkstatt
 * (Lerchenstraße, Hamburg) die typische Auto-Fahrzeit VON der Werkstatt
 * (TomTom Routing, departAt = Werktag vormittag → historische Verkehrsmuster).
 * PLZ, die bereits im aktuellen mobilen Einsatzgebiet liegen (TomTom Reachable
 * Range der aktiven mobilen Kalender), werden ausgespart.
 *
 * Nutzt die vorhandene Projekt-Integration:
 *   ../../lib/tomtom.js    (geocode, calculateRoute — inkl. TOMTOM_REFERER)
 *   ../../lib/timemap.js   (getIsochrone → Reachable-Range-Polygon)
 *   ../../lib/calendars.js (aktive mobile Kalender aus Airtable)
 * → braucht die TomTom-migrierte Codebasis + den Projekt-Key aus .env.
 *   Deshalb auf dem Server laufen lassen (bookingTool bzw. bookingTool-dev),
 *   nicht in der ggf. veralteten lokalen Kopie.
 *
 * Ausgabe nach scripts/zonen/out/: plz-fahrzeiten.json + zonen-daten.js
 *
 * Aufruf:  cd /opt/spoxhub/bookingTool-dev && node scripts/zonen/build-plz-fahrzeiten.js
 * Optional: ZONEN_DEPART_AT=2026-09-22T09:00:00+02:00
 *           ZONEN_WORKSHOP="Lerchenstraße 16, 22765 Hamburg"
 *           ZONEN_CONCURRENCY=4
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const fs = require('fs');
const { haversineKm, pointInAnyShape } = require('./lib/geo-utils');
const tomtom = require('../../lib/tomtom');
const { getActiveMobileCalendars } = require('../../lib/calendars');
const { getIsochrone } = require('../../lib/timemap');

const OUT_DIR = path.join(__dirname, 'out');
const CSV_CACHE = path.join(OUT_DIR, 'plz_geocoord.csv');
const DRIVE_CACHE = path.join(OUT_DIR, '.drivetimes-cache.json');
const PLZ_CSV_URL =
  'https://raw.githubusercontent.com/WZBSocialScienceCenter/plz_geocoord/master/plz_geocoord.csv';

const WORKSHOP_QUERY = process.env.ZONEN_WORKSHOP || 'Lerchenstraße 16, 22765 Hamburg';
const OUTER_KM = 125;
const INNER_KM = 20;
const CONCURRENCY = Number(process.env.ZONEN_CONCURRENCY) || 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (n) => Math.round(n * 10) / 10;

/** Nächster Werktag 09:00 (CEST, +02:00) — repräsentative Abfahrtszeit. */
function defaultDepartAt() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return new Date(`${yyyy}-${mm}-${dd}T09:00:00+02:00`);
}

async function loadPlzCentroids() {
  if (!fs.existsSync(CSV_CACHE)) {
    console.log(`↓ Lade PLZ-Zentroide von ${PLZ_CSV_URL}`);
    const r = await fetch(PLZ_CSV_URL);
    if (!r.ok) throw new Error(`PLZ-CSV Download fehlgeschlagen: HTTP ${r.status}`);
    fs.writeFileSync(CSV_CACHE, await r.text());
  }
  const lines = fs.readFileSync(CSV_CACHE, 'utf8').trim().split('\n').slice(1);
  const out = [];
  for (const line of lines) {
    const [plz, lat, lng] = line.split(',');
    const la = Number(lat), ln = Number(lng);
    if (plz && Number.isFinite(la) && Number.isFinite(ln)) out.push({ plz: plz.trim(), lat: la, lng: ln });
  }
  return out;
}

async function loadEinsatzgebietShapes(departAt) {
  try {
    const cals = await getActiveMobileCalendars();
    if (!cals.length) { console.log('• Keine aktiven mobilen Kalender — keine Einsatzgebiets-Maske.'); return []; }
    let shapes = [];
    for (const c of cals) {
      const sh = await getIsochrone({ lat: c.lat, lng: c.lng, maxMinutes: c.maxMin, departAt });
      shapes = shapes.concat(sh);
      console.log(`• Isochrone "${c.name}" (${c.maxMin} Min): ${sh.length} Shape(s)`);
    }
    return shapes;
  } catch (e) {
    console.warn('⚠ Einsatzgebiets-Maske übersprungen:', e.message);
    return [];
  }
}

/** Einfacher Concurrency-Pool. */
async function mapPool(items, worker, concurrency) {
  let idx = 0;
  const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

async function computeDriveTimes(origin, targets, departAt) {
  let cache = {};
  if (fs.existsSync(DRIVE_CACHE)) {
    try { cache = JSON.parse(fs.readFileSync(DRIVE_CACHE, 'utf8')); } catch { cache = {}; }
  }
  // Null-Einträge (fehlgeschlagene Routen aus früheren Läufen) erneut versuchen.
  const todo = targets.filter((t) => !(t.plz in cache) || cache[t.plz] == null);
  console.log(`• Fahrzeiten: ${targets.length - todo.length} aus Cache, ${todo.length} neu/Retry (Concurrency ${CONCURRENCY}).`);

  let done = 0, failed = 0, sinceSave = 0;
  await mapPool(todo, async (t) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await tomtom.calculateRoute(origin, { lat: t.lat, lng: t.lng }, { departAt });
        cache[t.plz] = Math.round(r.travelTimeSeconds / 60);
        break;
      } catch (e) {
        if (attempt === 0) { await sleep(1000); continue; } // 1× Retry (z.B. 429)
        cache[t.plz] = null; failed++;
      }
    }
    done++; sinceSave++;
    if (sinceSave >= 50) { fs.writeFileSync(DRIVE_CACHE, JSON.stringify(cache)); sinceSave = 0; }
    if (done % 100 === 0) console.log(`  … ${done}/${todo.length}`);
  }, CONCURRENCY);

  fs.writeFileSync(DRIVE_CACHE, JSON.stringify(cache));
  if (failed) console.warn(`⚠ ${failed} PLZ ohne Route (driveMinutes = null).`);
  return cache;
}

async function main() {
  if (!process.env.TOMTOM_API_KEY) {
    console.error('✗ TOMTOM_API_KEY fehlt in .env.');
    process.exit(1);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const departAt = process.env.ZONEN_DEPART_AT ? new Date(process.env.ZONEN_DEPART_AT) : defaultDepartAt();
  console.log(`\n== Zonen-Prototyp — Fahrzeit-Berechnung ==`);
  console.log(`Abfahrtszeit (departAt): ${departAt.toISOString()} (typische Verkehrslage)`);

  // 1) Werkstatt geokodieren
  const werkstatt = await tomtom.geocode(WORKSHOP_QUERY);
  if (!werkstatt) throw new Error(`Geocoding lieferte keinen Treffer für "${WORKSHOP_QUERY}"`);
  console.log(`Werkstatt: ${werkstatt.label} → ${werkstatt.lat.toFixed(5)}, ${werkstatt.lng.toFixed(5)}`);

  // 2) PLZ laden + auf 125 km filtern, 20-km-Ring markieren
  const all = await loadPlzCentroids();
  const candidates = [];
  for (const p of all) {
    const d = haversineKm(werkstatt, p);
    if (d > OUTER_KM) continue;
    candidates.push({
      plz: p.plz, lat: p.lat, lng: p.lng,
      distanceKm: round1(d),
      within20km: d <= INNER_KM,
      bereitsAbgedeckt: false,
      driveMinutes: null
    });
  }
  console.log(`PLZ-Kandidaten ≤${OUTER_KM} km: ${candidates.length} (davon ≤${INNER_KM} km: ${candidates.filter((c) => c.within20km).length})`);

  // 3) Einsatzgebiets-Maske
  const shapes = await loadEinsatzgebietShapes(departAt);
  if (shapes.length) {
    for (const c of candidates) c.bereitsAbgedeckt = pointInAnyShape(c, shapes);
    console.log(`Bereits im Einsatzgebiet (ausgespart): ${candidates.filter((c) => c.bereitsAbgedeckt).length}`);
  }

  // 4) TomTom-Fahrzeiten für die verbleibenden PLZ
  const targets = candidates.filter((c) => !c.bereitsAbgedeckt);
  console.log(`→ ${targets.length} TomTom-Routing-Abfragen`);
  const cache = await computeDriveTimes(werkstatt, targets, departAt);
  for (const c of targets) c.driveMinutes = c.plz in cache ? cache[c.plz] : null;

  // 5) Ausgabe
  const payload = {
    werkstatt,
    generatedAt: new Date().toISOString(),
    departAt: departAt.toISOString(),
    radii: { innerKm: INNER_KM, outerKm: OUTER_KM },
    plz: candidates.sort((a, b) => (a.driveMinutes ?? 1e9) - (b.driveMinutes ?? 1e9))
  };
  fs.writeFileSync(path.join(OUT_DIR, 'plz-fahrzeiten.json'), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'zonen-daten.js'), 'window.ZONEN = ' + JSON.stringify(payload) + ';\n');

  const withTime = candidates.filter((c) => Number.isFinite(c.driveMinutes));
  const mins = withTime.map((c) => c.driveMinutes);
  console.log(`\n✓ Fertig. ${candidates.length} PLZ gesamt, ${withTime.length} mit Fahrzeit.`);
  if (mins.length) console.log(`  Fahrzeit-Spanne: ${Math.min(...mins)}–${Math.max(...mins)} Min.`);
  try { console.log(`  TomTom-Calls:`, tomtom.getCallStats && tomtom.getCallStats()); } catch {}
  console.log(`  → scripts/zonen/out/plz-fahrzeiten.json + zonen-daten.js`);
  console.log(`  Karte: scripts/zonen/zonen-prototyp.html\n`);
}

main().catch((e) => { console.error('✗ Fehler:', e.message); process.exit(1); });
