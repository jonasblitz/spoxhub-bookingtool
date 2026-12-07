const express = require('express');
const router = express.Router();
const { loadCalendars, updateCalendarFields, invalidateCache } = require('../lib/calendars');
const { getIsochrone } = require('../lib/timemap');
const { listGeocoded, syncFromEtermin } = require('../lib/locations');
const serviceAreas = require('../lib/service-areas');

router.get('/calendars', async (req, res) => {
  try {
    invalidateCache();
    const cals = await loadCalendars();
    res.json({ calendars: cals });
  } catch (err) {
    console.error('[admin] calendars error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.patch('/calendars/:recordId', async (req, res) => {
  const { recordId } = req.params;
  const {
    startLat, startLng, maxMin, aktiv,
    arbeitszeitStart, arbeitszeitEnde,
    pausenLaenge, pausenFenstrStart, pausenFenstrEnde,
    samstagsAktiv, travelBufferMin
  } = req.body || {};
  const fields = {};
  if (startLat !== undefined && startLat !== null && !Number.isNaN(Number(startLat))) fields.StartLat = Number(startLat);
  if (startLng !== undefined && startLng !== null && !Number.isNaN(Number(startLng))) fields.StartLng = Number(startLng);
  if (maxMin   !== undefined && maxMin   !== null && !Number.isNaN(Number(maxMin)))   fields.MaxFahrzeitMin = Number(maxMin);
  if (aktiv    !== undefined) fields.Aktiv = !!aktiv;
  if (arbeitszeitStart !== undefined) fields.ArbeitszeitStart = String(arbeitszeitStart || '');
  if (arbeitszeitEnde  !== undefined) fields.ArbeitszeitEnde  = String(arbeitszeitEnde  || '');
  if (pausenLaenge !== undefined && pausenLaenge !== null && !Number.isNaN(Number(pausenLaenge))) fields.PausenLaenge = Number(pausenLaenge);
  if (pausenFenstrStart !== undefined) fields.PausenFenstrStart = String(pausenFenstrStart || '');
  if (pausenFenstrEnde  !== undefined) fields.PausenFenstrEnde  = String(pausenFenstrEnde  || '');
  if (samstagsAktiv !== undefined) fields.SamstagsAktiv = !!samstagsAktiv;
  if (travelBufferMin !== undefined && travelBufferMin !== null && !Number.isNaN(Number(travelBufferMin))) fields.TravelBufferMin = Number(travelBufferMin);
  if (Object.keys(fields).length === 0) {
    return res.status(400).json({ error: 'Keine Felder zum Update' });
  }
  try {
    const result = await updateCalendarFields(recordId, fields);
    res.json({ ok: true, record: result });
  } catch (err) {
    console.error('[admin] update error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/isochrone/:recordId', async (req, res) => {
  const { recordId } = req.params;
  try {
    const cals = await loadCalendars();
    const cal = cals.find(c => c.recordId === recordId);
    if (!cal) return res.status(404).json({ error: 'Kalender nicht gefunden' });
    // Optionaler Fahrzeit-Override (?maxMin=) für den Editor.
    const maxMin = Number(req.query.maxMin) > 0 ? Number(req.query.maxMin) : cal.maxMin;
    if (!Number.isFinite(cal.lat) || !Number.isFinite(cal.lng) || !(maxMin > 0)) {
      return res.status(400).json({ error: 'StartLat/StartLng/MaxFahrzeitMin fehlt' });
    }
    const shapes = await getIsochrone({ lat: cal.lat, lng: cal.lng, maxMinutes: maxMin });
    res.json({ shapes, calendar: cal, maxMin });
  } catch (err) {
    console.error('[admin] isochrone error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/locations', async (req, res) => {
  try {
    const locations = await listGeocoded();
    res.json({ locations });
  } catch (err) {
    console.error('[admin] locations error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/locations/sync', async (req, res) => {
  const days = Number(req.body?.days) || 365;
  try {
    const messages = [];
    const stats = await syncFromEtermin({ days, log: msg => messages.push(msg) });
    res.json({ ok: true, stats, log: messages });
  } catch (err) {
    console.error('[admin] locations sync error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Einsatzgebiete (Polygone) ──────────────────────────────────────────────

// Alle gespeicherten Gebiete als GeoJSON-FeatureCollection.
router.get('/service-areas', async (req, res) => {
  try {
    res.json(await serviceAreas.getGeoJSON());
  } catch (err) {
    console.error('[admin] service-areas get error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Gebiet speichern/ersetzen. Body: { calendarId (eTermin-ID), name, geojson, color }
router.post('/service-areas', async (req, res) => {
  const { calendarId, name, geojson, color } = req.body || {};
  if (!Number.isFinite(Number(calendarId)) || !name || !geojson) {
    return res.status(400).json({ error: 'calendarId, name, geojson erforderlich' });
  }
  try {
    const id = await serviceAreas.upsertAreaFromGeoJSON(Number(calendarId), String(name), geojson, color || '#2563eb');
    res.json({ ok: true, id });
  } catch (err) {
    console.error('[admin] service-areas save error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Gebiet löschen.
router.delete('/service-areas/:id', async (req, res) => {
  try {
    await serviceAreas.deleteArea(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] service-areas delete error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
