const test = require('node:test');
const assert = require('node:assert/strict');
const md = require('../lib/spoxhub-masterdata');
const { placeQuery, buildConfirmPayload } = require('../lib/spoxhub-booking');

test('mapBrands: nur bei passendem Standort, Format wie Airtable', () => {
  const data = {
    site: 'bremen',
    brands: [
      { id: 'b1', name: 'Urban Arrow', bikedata_brand_id: 7, preferred: false, blocked: true },
      { id: 'b2', name: 'Rose', bikedata_brand_id: null, preferred: true, blocked: false }
    ]
  };
  assert.equal(md.mapBrands(data, 'hamburg'), null);
  assert.equal(md.mapBrands({ brands: [] }, 'bremen'), null);
  assert.deepEqual(md.mapBrands(data, 'bremen'), [
    { id: 'b2', name: 'Rose', brandId: null, blacklist: false, preferred: true },
    { id: 'b1', name: 'Urban Arrow', brandId: 7, blacklist: true, preferred: false }
  ]);
});

test('mapServicePrices: alte API ohne site → null', () => {
  assert.equal(md.mapServicePrices({ services: [{ airtable_id: 'rec1' }] }, 'hamburg'), null);
  const m = md.mapServicePrices({
    site: 'hamburg',
    services: [{ airtable_id: 'rec1', default_price: '72', price_additional: 72, material_gross: 0, is_minimum_price: false }, { id: 'x' }]
  }, 'hamburg');
  assert.deepEqual([...m.keys()], ['rec1']);
  assert.deepEqual(m.get('rec1'), { price: 72, addPrice: 72, material: 0, isMinimumPrice: false });
});

test('applySitePrices: Preise überschreiben, nicht angebotene Leistungen fallen weg', () => {
  const catalog = {
    version: 'airtable',
    bereiche: [
      { id: 'a', name: 'A', leistungen: [
        { id: 'rec1', basePrice: 40, addPrice: null, materialkosten: 10, materialsIncluded: false },
        { id: 'rec2', basePrice: 20 }
      ] },
      { id: 'b', name: 'B', leistungen: [{ id: 'rec3', basePrice: 5 }] }
    ]
  };
  const prices = new Map([['rec1', { price: 30, addPrice: 25, material: 0, isMinimumPrice: true }]]);
  const out = md.applySitePrices(catalog, prices);
  assert.equal(out.priceSource, 'spoxhub');
  assert.equal(out.bereiche.length, 1);
  assert.deepEqual(out.bereiche[0].leistungen, [
    { id: 'rec1', basePrice: 30, addPrice: 25, materialkosten: null, materialsIncluded: true, isMinimumPrice: true }
  ]);
  assert.equal(md.applySitePrices(catalog, null), catalog);
});

test('ohne Schalter keine SpoxHub-Stammdaten', async () => {
  delete process.env.SPOXHUB_MASTERDATA;
  assert.equal(md.isEnabled(), false);
  assert.equal(await md.getBrands('hamburg'), null);
  assert.equal(await md.getServicePrices('hamburg'), null);
});

test('Standort geht in Abfrage und Buchung an SpoxHub', () => {
  // Adresse geht als Header X-Service-Address, nicht in die Query (Logs).
  assert.deepEqual(placeQuery('werkstatt', 'hamburg'), { location_type: 'werkstatt', site: 'hamburg' });
  assert.deepEqual(placeQuery('mobil', null), { location_type: 'mobil' });
  const body = buildConfirmPayload({ site: 'hamburg', customer: {}, bike: {} }, { holdId: 'h', selections: [] });
  assert.equal(body.site, 'hamburg');
});

test('Abgabetag: Tage und Buchungsdaten für SpoxHub', () => {
  const { mapDropOffDays, buildDropOffPayload } = require('../lib/spoxhub-booking');
  assert.deepEqual(mapDropOffDays({ days: [{ date: '2027-01-05', available: true, drop_off_from: '08:00', drop_off_to: '18:00', return_from: '2027-01-07' }] }), [
    { date: '2027-01-05', available: true, dropOffFrom: '08:00', dropOffTo: '18:00', returnFrom: '2027-01-07' }
  ]);
  const body = buildDropOffPayload(
    { site: 'bremen', locationType: 'werkstatt', selectedSlot: { date: '2027-01-05', dayBooking: true }, customer: { vorname: 'A', name: 'B' }, bike: {}, payment: { method: 'paypal', amount: 20 } },
    { selections: [{ service_id: 'u1', quantity: 1 }], idempotencyKey: 'k' }
  );
  assert.equal(body.date, '2027-01-05');
  assert.equal(body.site, 'bremen');
  assert.equal(body.location_type, 'werkstatt');
  assert.equal(body.payment, null);
  assert.equal(body.deposit_paid, null);
  assert.equal(body.idempotency_key, 'k');
  assert.equal('hold_id' in body, false);
});
