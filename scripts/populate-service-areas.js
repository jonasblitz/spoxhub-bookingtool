#!/usr/bin/env node
/**
 * populate-service-areas.js
 *
 * Erzeugt für jeden aktiven MOBILEN Kalender ein Einsatzgebiets-Polygon aus der
 * TomTom Reachable-Range (Basis StartLat/Lng, Budget MaxFahrzeitMin) und schreibt
 * es als MultiPolygon nach Supabase (service_areas). So entsteht ein Startzustand,
 * der dem bisherigen MaxFahrzeitMin-Verhalten entspricht — von Hand nachzeichnen/
 * ersetzen geht danach per geojson.io + import-service-area-geojson.js.
 *
 *   node scripts/populate-service-areas.js            # alle aktiven Mobil-Kalender
 *   node scripts/populate-service-areas.js --dry      # nur anzeigen
 *
 * Idempotent: ersetzt das Auto-Gebiet gleichen Namens pro Kalender.
 */

require('dotenv').config();
const tomtom = require('../lib/tomtom');
const { getActiveMobileCalendars } = require('../lib/calendars');
const { upsertAreaFromGeoJSON } = require('../lib/service-areas');

const DRY = process.argv.includes('--dry');

// Boundary [{lat,lng}] → geschlossenes GeoJSON-Polygon ([lng,lat]-Reihenfolge).
function boundaryToGeoJSONPolygon(boundary) {
  const ring = boundary.map(p => [p.lng, p.lat]);
  const first = ring[0], last = ring[ring.length - 1];
  if (!first || !last || first[0] !== last[0] || first[1] !== last[1]) {
    if (first) ring.push([first[0], first[1]]); // Ring schließen
  }
  return { type: 'Polygon', coordinates: [ring] };
}

(async () => {
  const cals = await getActiveMobileCalendars();
  console.log(`[populate] ${cals.length} aktive Mobil-Kalender${DRY ? ' (DRY)' : ''}\n`);

  for (const cal of cals) {
    if (!Number.isFinite(cal.lat) || !Number.isFinite(cal.lng) || !(cal.maxMin > 0)) {
      console.warn(`  [skip] ${cal.name}: keine Basis/MaxFahrzeit`); continue;
    }
    const departAt = new Date(); departAt.setHours(departAt.getHours() + 1, 0, 0, 0);
    const { boundary } = await tomtom.calculateReachableRange(
      { lat: cal.lat, lng: cal.lng }, { timeBudgetSec: cal.maxMin * 60, departAt }
    );
    const geojson = boundaryToGeoJSONPolygon(boundary);
    const name = `${cal.name} (Auto ${cal.maxMin}min)`;
    if (DRY) {
      console.log(`  [dry] ${cal.name} (Kal ${cal.id}): ${boundary.length} Punkte → "${name}"`);
      continue;
    }
    const id = await upsertAreaFromGeoJSON(cal.id, name, geojson, cal.prio === 1 ? '#2563eb' : '#16a34a');
    console.log(`  [ok] ${cal.name} (Kal ${cal.id}): ${boundary.length} Punkte → service_area ${id}`);
  }
  console.log('\n[populate] fertig.');
})().catch(e => { console.error('[populate] FATAL', e.message); process.exit(1); });
