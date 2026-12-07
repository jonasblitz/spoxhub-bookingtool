/**
 * Öffentliche Einsatzgebiet-Karte (zum Einbetten auf der Webseite).
 *
 *   GET /einsatzgebiet       → Karten-Seite (public/einsatzgebiet-karte.html)
 *   GET /einsatzgebiet/data  → Union aller aktiven Gebiete als GeoJSON (live)
 *
 * Bewusst OHNE Plugin-Key/Auth (öffentlich) und mit CORS auf dem Daten-Endpoint,
 * damit externe Seiten die Karte per iframe einbetten — und die Grenze sich
 * automatisch aktualisiert, sobald Gebiete im Backend geändert werden.
 * Isoliert von api-geo.js (Kunden-Geo-Check bleibt unberührt).
 */

const express = require('express');
const path = require('path');
const router = express.Router();
const supabase = require('../lib/supabase');

router.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'einsatzgebiet-karte.html'));
});

router.get('/data', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const admin = supabase.getAdminClient();
    const { data, error } = await admin.rpc('service_area_union_geojson');
    if (error) throw error;
    res.set('Cache-Control', 'public, max-age=300'); // 5 Min Cache
    res.json(data || null);
  } catch (err) {
    console.error('[public-map] union error:', err.message);
    res.status(500).json({ error: 'map data unavailable' });
  }
});

module.exports = router;
