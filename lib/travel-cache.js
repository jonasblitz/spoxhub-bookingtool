/**
 * lib/travel-cache.js — Fahrzeit zwischen zwei Punkten, gecacht.
 *
 * getTravelTime(origin, dest, departAt) liefert die Fahrzeit in Sekunden,
 * abhängig von Abfahrtszeit (Wochentag+Stunde). Ablauf:
 *   1. Cache-Lookup in Supabase `travel_time_cache` (Koordinaten auf 4 Dezimal-
 *      stellen gerundet + Wochentag + Stunde). Treffer gilt, wenn < 30 Tage alt.
 *   2. Sonst TomTom-Routing mit departAt → Ergebnis cachen → zurückgeben.
 *   3. Bei TomTom-Fehler: KONSERVATIVER Fallback (Luftlinie × Umwegfaktor bei
 *      niedriger Durchschnittsgeschwindigkeit) + Log. Eine Buchung darf nie an
 *      einem TomTom-Ausfall scheitern, aber das Ergebnis muss großzügig sein.
 *
 * Genutzt von der Slot-Engine (lib/etermin.js) für die tageszeitabhängige
 * Fahrzeit-Blockung zwischen Terminen.
 */

const supabase = require('./supabase');
const tomtom = require('./tomtom');

const CACHE_TTL_DAYS = 30;
// Konservativer Fallback: eher zu VIEL Fahrzeit blocken als zu wenig.
const FALLBACK_AVG_KMH = 55;   // niedrig angesetzt (Stadt/Verkehr)
const FALLBACK_DETOUR  = 1.4;  // Luftlinie → Straße

function round4(n) { return Math.round(n * 1e4) / 1e4; }
function key(p) { return `${round4(p.lat)},${round4(p.lng)}`; }

function haversineMeters(a, b) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function conservativeFallbackSeconds(origin, dest) {
  const meters = haversineMeters(origin, dest) * FALLBACK_DETOUR;
  const mps = (FALLBACK_AVG_KMH * 1000) / 3600;
  return Math.round(meters / mps);
}

/**
 * @param {{lat:number,lng:number}} origin
 * @param {{lat:number,lng:number}} dest
 * @param {Date} departAt
 * @returns {Promise<{ seconds:number, trafficDelaySeconds:number, source:'cache'|'api'|'fallback' }>}
 */
async function getTravelTime(origin, dest, departAt) {
  const weekday = departAt.getDay();          // 0-6
  const hour = departAt.getHours();           // 0-23
  const oKey = key(origin), dKey = key(dest);

  // 1) Cache-Lookup
  const admin = supabase.getAdminClient();
  try {
    const { data } = await admin
      .from('travel_time_cache')
      .select('travel_seconds, traffic_delay_seconds, fetched_at')
      .eq('origin_key', oKey).eq('dest_key', dKey)
      .eq('weekday', weekday).eq('hour', hour)
      .limit(1).maybeSingle();
    if (data) {
      const ageDays = (Date.now() - new Date(data.fetched_at).getTime()) / 86400e3;
      if (ageDays < CACHE_TTL_DAYS) {
        return { seconds: data.travel_seconds, trafficDelaySeconds: data.traffic_delay_seconds || 0, source: 'cache' };
      }
    }
  } catch (e) {
    console.warn('[travel-cache] lookup failed:', e.message);
  }

  // 2) TomTom
  try {
    const r = await tomtom.calculateRoute(origin, dest, { departAt });
    // Cache upsert (fail-soft)
    admin.from('travel_time_cache').upsert({
      origin_key: oKey, dest_key: dKey, weekday, hour,
      travel_seconds: r.travelTimeSeconds, traffic_delay_seconds: r.trafficDelaySeconds,
      fetched_at: new Date().toISOString()
    }, { onConflict: 'origin_key,dest_key,weekday,hour' })
      .then(({ error }) => { if (error) console.warn('[travel-cache] upsert:', error.message); });
    return { seconds: r.travelTimeSeconds, trafficDelaySeconds: r.trafficDelaySeconds, source: 'api' };
  } catch (e) {
    // 3) Konservativer Fallback
    const seconds = conservativeFallbackSeconds(origin, dest);
    console.warn(`[travel-cache] TomTom failed (${e.message}) → Fallback ${Math.round(seconds / 60)} min`);
    return { seconds, trafficDelaySeconds: 0, source: 'fallback' };
  }
}

module.exports = { getTravelTime, conservativeFallbackSeconds };
