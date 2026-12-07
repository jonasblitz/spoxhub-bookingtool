#!/usr/bin/env node
/**
 * import-service-area-geojson.js
 *
 * Importiert ein von Hand gezeichnetes Einsatzgebiet (z.B. auf geojson.io) als
 * service_area in Supabase. Ersetzt ein Gebiet gleichen Namens pro Kalender.
 *
 *   node scripts/import-service-area-geojson.js <geojson-datei> --calendar <eTerminKalenderID> --name "<Name>" [--color "#hex"]
 *
 * Die Datei darf ein Polygon/MultiPolygon, ein Feature oder eine
 * FeatureCollection (erstes Polygon-Feature) sein.
 */

require('dotenv').config();
const fs = require('fs');
const { upsertAreaFromGeoJSON } = require('../lib/service-areas');

function arg(flag) { const i = process.argv.indexOf(flag); return i > -1 ? process.argv[i + 1] : null; }

function extractGeometry(json) {
  if (!json || !json.type) throw new Error('Kein GeoJSON');
  if (json.type === 'Polygon' || json.type === 'MultiPolygon') return json;
  if (json.type === 'Feature') return extractGeometry(json.geometry);
  if (json.type === 'FeatureCollection') {
    const f = (json.features || []).find(x => x.geometry &&
      (x.geometry.type === 'Polygon' || x.geometry.type === 'MultiPolygon'));
    if (!f) throw new Error('Kein Polygon/MultiPolygon in der FeatureCollection');
    return f.geometry;
  }
  throw new Error(`Nicht unterstützter GeoJSON-Typ: ${json.type}`);
}

(async () => {
  const file = process.argv[2];
  const calendarId = Number(arg('--calendar'));
  const name = arg('--name');
  const color = arg('--color') || '#2563eb';
  if (!file || !Number.isFinite(calendarId) || !name) {
    console.error('Usage: node scripts/import-service-area-geojson.js <datei> --calendar <id> --name "<Name>" [--color "#hex"]');
    process.exit(1);
  }
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const geom = extractGeometry(json);
  const id = await upsertAreaFromGeoJSON(calendarId, name, geom, color);
  console.log(`[import] "${name}" (Kal ${calendarId}) → service_area ${id}`);
})().catch(e => { console.error('[import] FATAL', e.message); process.exit(1); });
