// „ab“-/„bis zu“-Preise (Airtable „Mindestpreis“/„Hoechstpreis“) laufen vom Katalog
// bis in die Preisberechnung.
const { test } = require('node:test');
const assert = require('node:assert');

process.env.AIRTABLE_TOKEN = 'test';
process.env.AIRTABLE_BASE_ID = 'appTest';

const records = [
  { id: 'recAb', fields: { Leistung: 'Austausch Bremsbeläge', Kategorie: 'Bremsen', Preis: 36, Dauer: 25, Mindestpreis: true, Fahrradtyp: ['Ebike'] } },
  { id: 'recMax', fields: { Leistung: 'Austausch Bremsbeläge (max)', Kategorie: 'Bremsen', Preis: 72, Dauer: 25, Hoechstpreis: true, Fahrradtyp: ['Ebike'] } },
  { id: 'recFix', fields: { Leistung: 'Austausch Kette', Kategorie: 'Kette', Preis: 48, Dauer: 20, Fahrradtyp: ['Ebike'] } },
];

global.fetch = async (url) => {
  if (String(url).includes('tblxfZMerv61U0hjb')) {
    return { ok: true, json: async () => ({ records }) };
  }
  return { ok: false, status: 404, text: async () => 'not stubbed', json: async () => ({}) };
};

const { getCatalogForVehicle, invalidateCache } = require('../lib/catalog');
const { calculatePricing } = require('../lib/pricing');

test('Katalog gibt isMinimumPrice weiter', async () => {
  invalidateCache();
  const cat = await getCatalogForVehicle('ebike');
  const all = cat.bereiche.flatMap(b => b.leistungen);
  assert.strictEqual(all.find(l => l.id === 'recAb').isMinimumPrice, true);
  assert.strictEqual(all.find(l => l.id === 'recFix').isMinimumPrice, false);
  assert.strictEqual(all.find(l => l.id === 'recMax').isMaximumPrice, true);
  assert.strictEqual(all.find(l => l.id === 'recAb').isMaximumPrice, false);
});

test('Preisberechnung markiert Positionen und Gesamtbetrag als „ab“ bzw. „bis zu“', async () => {
  invalidateCache();
  const withMin = await calculatePricing({ serviceIds: ['recAb', 'recFix'], vehicleType: 'ebike', locationType: 'werkstatt' });
  assert.strictEqual(withMin.lineItems.find(i => i.id === 'recAb').isMinimumPrice, true);
  assert.strictEqual(withMin.hasMinimumPrice, true);

  const fixed = await calculatePricing({ serviceIds: ['recFix'], vehicleType: 'ebike', locationType: 'werkstatt' });
  assert.strictEqual(fixed.hasMinimumPrice, false);
  assert.strictEqual(fixed.hasMaximumPrice, false);

  const withMax = await calculatePricing({ serviceIds: ['recMax'], vehicleType: 'ebike', locationType: 'werkstatt' });
  assert.strictEqual(withMax.lineItems[0].isMaximumPrice, true);
  assert.strictEqual(withMax.hasMaximumPrice, true);
  assert.strictEqual(withMax.hasMinimumPrice, false);
});
