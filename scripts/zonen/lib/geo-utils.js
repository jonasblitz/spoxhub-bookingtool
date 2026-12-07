/**
 * Geo-Hilfen für den Zonen-Prototyp (keine externe Dependency).
 *   - haversineKm: Luftlinie in km zwischen zwei {lat,lng}
 *   - pointInAnyShape: Point-in-Polygon (Ray-Casting) gegen TravelTime-Isochronen
 *     (Shapes im Format [{ shell:[{lat,lng}], holes:[[{lat,lng}]] }], wie lib/timemap.js liefert)
 */

const R_KM = 6371;
const rad = (d) => (d * Math.PI) / 180;

function haversineKm(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.sqrt(s));
}

/** Ray-Casting: liegt {lat,lng} in einem Ring aus [{lat,lng}]? (lng = x, lat = y) */
function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].lng, yi = ring[i].lat;
    const xj = ring[j].lng, yj = ring[j].lat;
    const intersect =
      (yi > pt.lat) !== (yj > pt.lat) &&
      pt.lng < ((xj - xi) * (pt.lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** In der Shell, aber nicht in einem Loch. */
function pointInShape(pt, shape) {
  if (!shape || !Array.isArray(shape.shell)) return false;
  if (!pointInRing(pt, shape.shell)) return false;
  for (const hole of shape.holes || []) {
    if (pointInRing(pt, hole)) return false;
  }
  return true;
}

/** In irgendeiner der Isochronen-Shapes? */
function pointInAnyShape(pt, shapes) {
  for (const s of shapes || []) if (pointInShape(pt, s)) return true;
  return false;
}

module.exports = { haversineKm, pointInRing, pointInShape, pointInAnyShape };
