/**
 * Stammdaten je Standort aus SpoxHub (#17): Marken mit Sperre/Spezialisierung und
 * Leistungspreise. Ersetzt Schritt für Schritt die Airtable-Tabellen „Marken“ und
 * „Preisliste“ (Mehrstandortfähigkeit: Preis je Arbeitswert und Herstellersperre
 * hängen am Standort).
 *
 * Schalter: SPOXHUB_MASTERDATA=1 (dazu SPOXHUB_API_URL + SPOXHUB_API_KEY). Unabhängig
 * von BOOKING_BACKEND, also auch im eTermin-Betrieb.
 *
 * Rückfall: Solange SpoxHub die Endpunkte noch nicht kennt (404), nicht erreichbar ist
 * oder der Schalter aus ist, liefern die Funktionen null — Aufrufer nehmen dann wie
 * bisher Airtable.
 *
 * Vertrag (SpoxHub-Seite: Spoxhub/spoxhub#1787, #1788):
 *   GET /v1/booking/brands?site=<code>
 *     → { site, brands: [{ id, name, bikedata_brand_id, preferred, blocked }] }
 *   GET /v1/booking/services?site=<code>
 *     → { site, services: [{ id, airtable_id, default_price, price_additional,
 *                             material_gross, is_minimum_price, … }] }
 *     Nur am Standort angebotene Leistungen. Ohne `site` in der Antwort ist die API
 *     noch nicht standortfähig → keine Preise übernehmen.
 */

const spoxhub = require('./spoxhub-booking');

const CACHE_MS = 5 * 60 * 1000;

function isEnabled() {
  return ['1', 'true', 'ja'].includes(String(process.env.SPOXHUB_MASTERDATA || '').trim().toLowerCase())
    && spoxhub.isConfigured();
}

const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// ─── Reine Hilfsfunktionen (Tests) ────────────────────────────────────────

/** SpoxHub-Marken → Format von lib/brands.js */
function mapBrands(data, site) {
  if (!data || data.site !== site || !Array.isArray(data.brands)) return null;
  return data.brands
    .filter(b => b && b.name)
    .map(b => ({
      id: b.id,
      name: String(b.name),
      brandId: b.bikedata_brand_id ?? null,
      blacklist: !!b.blocked,
      preferred: !!b.preferred
    }))
    .sort((a, b) => (a.preferred === b.preferred ? a.name.localeCompare(b.name, 'de') : a.preferred ? -1 : 1));
}

/** SpoxHub-Leistungen → Map airtable_id → Preise; null = API (noch) nicht standortfähig. */
function mapServicePrices(data, site) {
  if (!data || data.site !== site || !Array.isArray(data.services)) return null;
  const map = new Map();
  for (const s of data.services) {
    if (!s || !s.airtable_id) continue;
    map.set(s.airtable_id, {
      price: num(s.default_price),
      addPrice: num(s.price_additional),
      material: num(s.material_gross),
      isMinimumPrice: !!s.is_minimum_price
    });
  }
  return map;
}

/**
 * Airtable-Katalog (Format aus lib/catalog.js transformToCatalog) mit den Preisen
 * eines Standorts überlagern. Leistungen, die der Standort nicht anbietet, fallen weg.
 */
function applySitePrices(catalog, priceMap) {
  if (!priceMap) return catalog;
  const bereiche = catalog.bereiche
    .map(b => ({
      ...b,
      leistungen: b.leistungen
        .filter(l => priceMap.has(l.id))
        .map(l => {
          const p = priceMap.get(l.id);
          const out = { ...l };
          if (p.price !== null) out.basePrice = p.price;
          if (p.addPrice !== null) out.addPrice = p.addPrice;
          if (p.material !== null) {
            out.materialkosten = p.material || null;
            out.materialsIncluded = !p.material;
          }
          out.isMinimumPrice = p.isMinimumPrice;
          return out;
        })
    }))
    .filter(b => b.leistungen.length > 0);
  return { ...catalog, bereiche, priceSource: 'spoxhub' };
}

// ─── Netzwerk mit Cache je Standort ──────────────────────────────────────

const _cache = new Map(); // key → { at, value }

async function cached(key, load) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  try {
    const value = await load();
    _cache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    if (e.status !== 404) console.warn(`[masterdata] ${key}: ${e.message}`);
    const value = hit ? hit.value : null;
    _cache.set(key, { at: Date.now(), value });
    return value;
  }
}

/** Marken eines Standorts oder null (→ Airtable). */
async function getBrands(site) {
  if (!isEnabled() || !site) return null;
  return cached(`brands:${site}`, async () => {
    const { data } = await spoxhub.request('GET', 'v1/booking/brands', { query: { site } });
    return mapBrands(data, site);
  });
}

/** Preise eines Standorts (Map airtable_id → Preise) oder null (→ Airtable-Preise). */
async function getServicePrices(site) {
  if (!isEnabled() || !site) return null;
  return cached(`services:${site}`, async () => {
    const { data } = await spoxhub.request('GET', 'v1/booking/services', { query: { site } });
    return mapServicePrices(data, site);
  });
}

module.exports = {
  isEnabled,
  mapBrands,
  mapServicePrices,
  applySitePrices,
  getBrands,
  getServicePrices,
  _reset: () => _cache.clear()
};
