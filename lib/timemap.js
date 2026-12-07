/**
 * lib/timemap.js — Isochrone-Polygon (Einsatzradius) für die Admin-Karte.
 *
 * Dateiname historisch (war TravelTime time-map); intern jetzt TomTom Reachable
 * Range (lib/tomtom.js). Signatur + Ausgabeformat bleiben, damit die Aufrufer
 * (routes/api-admin.js) und die Admin-Karte (public/admin.html → drawShapes)
 * unverändert funktionieren:
 *   getIsochrone({lat,lng,maxMinutes}) → [{ shell: [{lat,lng}], holes: [] }]
 *
 * TomTom liefert genau EIN Boundary-Polygon (ohne Löcher) → wir verpacken es in
 * das bisherige Shapes-Array mit leerem holes-Array.
 */

const tomtom = require('./tomtom');

async function getIsochrone({ lat, lng, maxMinutes, mode = 'driving' }) {
  if (!process.env.TOMTOM_API_KEY) {
    throw new Error('TomTom API nicht konfiguriert');
  }

  // Abfahrtszeit: nächste volle Stunde +1 (wie zuvor) — für den Admin-Radius
  // ist die exakte Verkehrszeit unkritisch, Hauptsache ein plausibles Muster.
  const departAt = new Date();
  departAt.setHours(departAt.getHours() + 1, 0, 0, 0);

  const { boundary } = await tomtom.calculateReachableRange(
    { lat, lng },
    { timeBudgetSec: Math.round(maxMinutes * 60), departAt }
  );

  if (!boundary.length) return [];
  return [{ shell: boundary, holes: [] }];
}

module.exports = { getIsochrone };
