/**
 * lib/traveltime.js — Geocoding + Erreichbarkeits-Check für den Kunden-Flow.
 *
 * Dateiname historisch (war TravelTime); intern läuft jetzt alles über TomTom
 * (lib/tomtom.js). Die Signaturen bleiben unverändert, damit die Aufrufer
 * (routes/api-geo.js) nicht angefasst werden müssen:
 *   - geocodeAddress(address)                         → { lat, lng, label } | null
 *   - checkReachabilityFrom(cLat, cLng, shop, maxMin) → { reachable, travelTimeMinutes }
 */

const zones = require('../data/zones.json');
const tomtom = require('./tomtom');

/**
 * Adresse geocodieren (TomTom Search). Gibt { lat, lng, label } oder null.
 */
async function geocodeAddress(address) {
  return tomtom.geocode(address);
}

/**
 * Stabiler Abfahrtszeitpunkt: nächster Werktag (Mo–Fr) zur gegebenen Stunde,
 * lokale Serverzeit. So ist der verkehrsabhängige Check nicht davon abhängig,
 * WANN der Kunde tippt (Rush Hour vs. Nacht), sondern spiegelt das typische
 * Service-Fenster.
 */
function nextWorkdayAt(hour = 10) {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d;
}

/**
 * Ist die Kundenadresse vom Startpunkt eines Kalenders innerhalb der
 * MaxFahrzeitMin erreichbar? Nutzt TomTom Routing mit fester Abfahrtszeit
 * (Werktag 10:00) + Grace-Puffer (sekundengenaue Fahrzeit vs. minutengerundetes
 * Limit). Env-Override: TOMTOM_GRACE_SECONDS (Fallback TRAVELTIME_GRACE_SECONDS,
 * Default 90).
 *
 * @returns {Promise<{ reachable: boolean, travelTimeMinutes: number|null }>}
 */
async function checkReachabilityFrom(customerLat, customerLng, shop, maxMinutes) {
  const graceRaw = process.env.TOMTOM_GRACE_SECONDS;
  const graceSec = Number.isFinite(+graceRaw) ? Math.max(0, +graceRaw) : 90;
  const limitMinutes = maxMinutes || zones.maxTravelTimeMinutes;
  const maxSeconds = limitMinutes * 60 + graceSec;

  const departAt = nextWorkdayAt(10);
  let route;
  try {
    route = await tomtom.calculateRoute(
      { lat: shop.lat, lng: shop.lng },
      { lat: customerLat, lng: customerLng },
      { departAt }
    );
  } catch (err) {
    // Kein Fahrweg gefunden / API-Fehler → nicht erreichbar (konservativ).
    console.warn('[traveltime] calculateRoute failed:', err.message);
    return { reachable: false, travelTimeMinutes: null };
  }

  const travelTimeMinutes = Math.round(route.travelTimeSeconds / 60);
  return {
    reachable: route.travelTimeSeconds <= maxSeconds,
    travelTimeMinutes
  };
}

module.exports = { geocodeAddress, checkReachabilityFrom };
