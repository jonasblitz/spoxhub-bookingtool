/**
 * lib/service-areas.js — Einsatzgebiete (PostGIS-Polygone in Supabase).
 *
 * Ersetzt den Live-Routing-Buchbarkeits-Check durch Point-in-Polygon:
 * `calendarsForLocation(lat,lng)` gibt die eTermin-Kalender-IDs zurück, deren
 * Gebiet den Punkt enthält — komplett ohne externe API.
 *
 * Verknüpfung zu den Fahrzeugen läuft über `etermin_calendar_id` (Kalender
 * liegen in Airtable, keine Supabase-vehicles-Tabelle).
 */

const supabase = require('./supabase');

/**
 * @returns {Promise<number[]>} eTermin-Kalender-IDs, die diesen Punkt bedienen
 */
async function calendarsForLocation(lat, lng) {
  const admin = supabase.getAdminClient();
  const { data, error } = await admin.rpc('calendars_for_location', { p_lat: lat, p_lng: lng });
  if (error) throw new Error(`calendars_for_location: ${error.message}`);
  // RPC gibt setof integer → Array von { calendars_for_location: <id> } oder [ids]
  return (data || []).map(row => (typeof row === 'object' ? Object.values(row)[0] : row)).map(Number);
}

/**
 * Legt ein Einsatzgebiet aus GeoJSON (Polygon/MultiPolygon) an bzw. ersetzt es
 * (gleicher Kalender + Name). @returns {Promise<string>} service_area id
 */
async function upsertAreaFromGeoJSON(calendarId, name, geojson, color = '#2563eb') {
  const admin = supabase.getAdminClient();
  const { data, error } = await admin.rpc('upsert_service_area', {
    p_calendar_id: calendarId, p_name: name, p_geojson: geojson, p_color: color
  });
  if (error) throw new Error(`upsert_service_area: ${error.message}`);
  return data;
}

/**
 * FeatureCollection aller aktiven Gebiete (für die Kartenanzeige).
 */
async function getGeoJSON() {
  const admin = supabase.getAdminClient();
  const { data, error } = await admin.rpc('service_areas_geojson');
  if (error) throw new Error(`service_areas_geojson: ${error.message}`);
  return data;
}

/**
 * Löscht ein Einsatzgebiet per id.
 */
async function deleteArea(id) {
  const admin = supabase.getAdminClient();
  const { error } = await admin.from('service_areas').delete().eq('id', id);
  if (error) throw new Error(`deleteArea: ${error.message}`);
  return { ok: true };
}

module.exports = { calendarsForLocation, upsertAreaFromGeoJSON, getGeoJSON, deleteArea };
