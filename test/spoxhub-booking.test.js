const { test } = require('node:test');
const assert = require('node:assert/strict');
const sx = require('../lib/spoxhub-booking');

const MAP = new Map([['recA', 'uuid-a'], ['recB', 'uuid-b']]);

test('backend: Standard eTermin, nur "spoxhub" schaltet um', () => {
  const old = process.env.BOOKING_BACKEND;
  delete process.env.BOOKING_BACKEND;
  assert.equal(sx.backend(), 'etermin');
  process.env.BOOKING_BACKEND = 'SpoxHub ';
  assert.equal(sx.isEnabled(), true);
  process.env.BOOKING_BACKEND = 'irgendwas';
  assert.equal(sx.isEnabled(), false);
  if (old === undefined) delete process.env.BOOKING_BACKEND; else process.env.BOOKING_BACKEND = old;
});

test('toServiceSelections: Menge, Zusammenfassen, Grenzen', () => {
  assert.deepEqual(
    sx.toServiceSelections([{ id: 'recA', quantity: 2 }, { id: 'recB' }, { id: 'recA', quantity: '1' }], MAP),
    [{ service_id: 'uuid-a', quantity: 3 }, { service_id: 'uuid-b', quantity: 1 }]
  );
  assert.deepEqual(sx.toServiceSelections([{ id: 'recA', quantity: 500 }], MAP), [{ service_id: 'uuid-a', quantity: 99 }]);
});

test('toServiceSelections: unbekannte oder leere Auswahl wirft', () => {
  assert.throws(() => sx.toServiceSelections([{ id: 'recX' }], MAP), e => e.code === 'unbekannte_leistung' && /recX/.test(e.message));
  assert.throws(() => sx.toServiceSelections([], MAP), e => e.code === 'ungueltig');
});

test('servicesParam und parseCatalogServices', () => {
  assert.equal(sx.servicesParam([{ service_id: 'u1', quantity: 1 }, { service_id: 'u2', quantity: 3 }]), 'u1,u2:3');
  assert.deepEqual(sx.parseCatalogServices('recA:2, recB,,'), [{ id: 'recA', quantity: 2 }, { id: 'recB', quantity: 1 }]);
  assert.deepEqual(sx.parseCatalogServices(undefined), []);
});

test('berlinToIso: Winter- und Sommerzeit, Umstellungstag', () => {
  assert.equal(sx.berlinToIso('2026-12-15', '09:00'), '2026-12-15T08:00:00.000Z');
  assert.equal(sx.berlinToIso('2027-07-01', '09:30'), '2027-07-01T07:30:00.000Z');
  assert.equal(sx.berlinToIso('2027-03-28', '10:00'), '2027-03-28T08:00:00.000Z'); // Sommerzeit ab 02:00
  assert.equal(sx.berlinToIso('2027-10-31', '10:00'), '2027-10-31T09:00:00.000Z'); // Winterzeit ab 03:00
  assert.throws(() => sx.berlinToIso('2027-10-31', 'xx'));
});

test('monthRange', () => {
  assert.deepEqual(sx.monthRange(2027, 2), { from: '2027-02-01', to: '2027-02-28' });
  assert.deepEqual(sx.monthRange('2026', '12'), { from: '2026-12-01', to: '2026-12-31' });
});

test('mapAvailability und mapSlots im eTermin-Format', () => {
  assert.deepEqual(
    sx.mapAvailability({ days: [{ date: '2026-12-15', available: true, slot_count: 2 }, { date: '2026-12-16', available: false, slot_count: 0 }] }),
    [{ date: '2026-12-15', available: true, slotCount: 2 }, { date: '2026-12-16', available: false, slotCount: 0 }]
  );
  assert.deepEqual(
    sx.mapSlots({ slots: [{ start: '2026-12-15T08:00:00Z', end: '2026-12-15T09:15:00Z', start_local: '09:00', end_local: '10:15', label: '09:00 Uhr' }] }),
    [{ start: '09:00', end: '10:15', label: '09:00 Uhr' }]
  );
  assert.deepEqual(sx.mapSlots(null), []);
});

test('placeAddress: Werkstatt ohne Adresse', () => {
  assert.equal(sx.placeAddress('werkstatt', 'Hauptstr. 1'), null);
  assert.equal(sx.placeAddress('mobil', ' Hauptstr. 1, 10115 Berlin '), 'Hauptstr. 1, 10115 Berlin');
  assert.equal(sx.normalizeLocationType('quatsch'), 'werkstatt');
});

const STATE = {
  locationType: 'mobil',
  address: 'Teststr. 5, 10115 Berlin',
  vehicleType: 'cargobike',
  customer: {
    anrede: 'Frau', vorname: 'Erika', name: 'Muster', email: 'erika@example.org', mobil: '+491701234567',
    strasse: 'Teststr. 5', plz: '10115', ort: 'Berlin',
    rechnungFirma: 'Muster GmbH', rechnungStrasse: 'Firmenweg 1', rechnungPlz: '10117', rechnungOrt: 'Berlin'
  },
  bike: { marke: 'Riese & Müller', modell: 'Load 75', rahmennummer: 'WAV123', leasing: 'JobRad', leasingNr: 'L-1' },
  payment: { method: 'paypal', orderId: 'ORD1', captureId: 'CAP1', amount: 20, status: 'completed' },
  pricing: { total: 149 },
  agbAccepted: true, privacyAccepted: true, newsletterOptIn: false, feedbackOptIn: true,
  sessionId: 'sess-1'
};

test('buildConfirmPayload: PayPal-Buchung', () => {
  const sel = [{ service_id: 'uuid-a', quantity: 1 }];
  const p = sx.buildConfirmPayload(STATE, {
    holdId: 'hold-1', selections: sel, description: 'Bremse quietscht',
    mediaUrls: ['https://x.example/uploads/a.jpg', 'javascript:alert(1)']
  });
  assert.equal(p.hold_id, 'hold-1');
  assert.deepEqual(p.services, sel);
  assert.equal(p.location_type, 'mobil');
  assert.equal(p.address, 'Teststr. 5, 10115 Berlin');
  assert.deepEqual(p.customer.address, { street: 'Teststr. 5', zip: '10115', city: 'Berlin' });
  assert.equal(p.customer.billing.company, 'Muster GmbH');
  assert.equal(p.customer.salutation, 'Frau');
  assert.equal(p.bike.vehicle_type, 'cargobike');
  assert.equal(p.bike.leasing_provider, 'JobRad');
  assert.equal(p.bike.color, null);
  assert.equal(p.deposit_paid, 20);
  assert.deepEqual(p.payment, { provider: 'paypal', order_id: 'ORD1', capture_id: 'CAP1', amount: 20 });
  assert.equal(p.is_test, false);
  assert.deepEqual(p.media_urls, ['https://x.example/uploads/a.jpg']);
  assert.equal(p.client_total_gross, 149);
  assert.ok(p.consents.terms_at && p.consents.feedback_at);
  assert.equal(p.consents.newsletter_at, null);
  assert.equal(p.source.channel, 'bookingtool');
  assert.equal(p.description, 'Bremse quietscht');
});

test('buildConfirmPayload: Gutschein, Werkstatt, ohne Rechnungsadresse', () => {
  const st = {
    ...STATE,
    locationType: 'werkstatt',
    vehicleType: 'ebike',
    customer: { vorname: 'Max', name: 'Test', email: 'max@example.org', mobil: '0170 1' },
    payment: { method: 'voucher', code: 'GRATIS', amount: 20, status: 'completed' }
  };
  const p = sx.buildConfirmPayload(st, { holdId: 'h', selections: [{ service_id: 'u', quantity: 1 }], isTest: true });
  assert.equal(p.address, null);
  assert.equal(p.customer.billing, null);
  assert.equal(p.customer.address, null);
  assert.equal(p.deposit_paid, null);
  assert.deepEqual(p.payment, { provider: 'voucher', voucher_code: 'GRATIS', amount: 20 });
  assert.equal(p.is_test, true);
  assert.equal(p.bike.vehicle_type, 'ebike');
});

test('SPOXHUB_MAILS: Confirm und Tagestermin bitten SpoxHub um die Kundenmail', () => {
  const prev = process.env.SPOXHUB_MAILS;
  try {
    delete process.env.SPOXHUB_MAILS;
    assert.equal(sx.spoxhubMails(), false);
    assert.equal(sx.buildConfirmPayload({ customer: {}, bike: {} }, { holdId: 'h', selections: [] }).notify_customer, false);

    process.env.SPOXHUB_MAILS = '1';
    assert.equal(sx.spoxhubMails(), true);
    assert.equal(sx.buildConfirmPayload({ customer: {}, bike: {} }, { holdId: 'h', selections: [] }).notify_customer, true);
    const dropOff = () => sx.buildDropOffPayload(
      { locationType: 'werkstatt', selectedSlot: { date: '2027-01-05', dayBooking: true }, customer: {}, bike: {} },
      { selections: [], idempotencyKey: 'k' }
    );
    assert.equal(dropOff().notify_customer, true);
    delete process.env.SPOXHUB_MAILS;
    assert.equal(dropOff().notify_customer, false);
  } finally {
    if (prev === undefined) delete process.env.SPOXHUB_MAILS;
    else process.env.SPOXHUB_MAILS = prev;
  }
});

test('toServiceSelections: „Mein Problem ist nicht in der Liste“ bucht die Reparatur-Leistung', () => {
  const map = new Map([['recGXP2gtaUdTgemm', 'uuid-fehlersuche']]);
  assert.deepEqual(sx.toServiceSelections([{ id: 'recIom1bOmDLuoQSu', quantity: 1 }], map), [{ service_id: 'uuid-fehlersuche', quantity: 1 }]);
  assert.throws(() => sx.toServiceSelections([{ id: 'recUnbekannt' }], map), /nicht online buchbar/);
  assert.throws(() => sx.toServiceSelections([], map), e => e.code === 'ungueltig');
});

test('reminderEterminIds: nur gesetzte eTermin-Kennungen, robust bei leerer Antwort', () => {
  const ids = sx.reminderEterminIds({
    appointments: [
      { appointment_id: 'a1', etermin_booking_id: 'et-1' },
      { appointment_id: 'a2', etermin_booking_id: null },
      { appointment_id: 'a3', etermin_booking_id: 42 }
    ]
  });
  assert.deepEqual([...ids], ['et-1', '42']);
  assert.equal(sx.reminderEterminIds(null).size, 0);
  assert.equal(sx.reminderEterminIds({}).size, 0);
});

test('Tagestermin: Wunsch-Fertigstellung geht als Zeitpunkt mit, ein Wunsch vor der Abgabe nicht', () => {
  const state = readyWish => ({
    locationType: 'werkstatt', customer: {}, bike: {}, readyWish,
    selectedSlot: { date: '2027-01-05', dayBooking: true, dropOffFrom: '08:00', dropOffTo: '18:00' }
  });
  const sent = w => sx.buildDropOffPayload(state(w), { selections: [] }).requested_ready_at;
  assert.equal(new Date(sent({ date: '2027-01-06', time: '15:00' })).toISOString(), '2027-01-06T14:00:00.000Z');
  // Ohne Uhrzeit: Ende des Abgabezeitraums
  assert.equal(new Date(sent({ date: '2027-01-06', time: '' })).toISOString(), '2027-01-06T17:00:00.000Z');
  assert.equal(sent({ date: '2027-01-04', time: '15:00' }), undefined);
  assert.equal(sent({ date: 'quatsch' }), undefined);
  assert.equal(sent(null), undefined);
});

test('Bestätigungsmail Tagestermin: 48 Stunden und Wunsch ohne Zusage', () => {
  const { buildConfirmation } = require('../lib/mailer');
  const mail = readyWish => buildConfirmation({
    bookingId: 'A-1', start: '2027-01-05 08:00', end: '2027-01-05 18:00', locationType: 'werkstatt',
    dropOff: true, returnFrom: '2027-01-07', readyWish
  }).text;
  assert.match(mail(null), /innerhalb von 48 Stunden nach der Annahme.*voraussichtlich ab Donnerstag/);
  assert.doesNotMatch(mail(null), /Wunsch/);
  assert.match(mail('2027-01-06 15:00'), /48 Stunden[\s\S]*Wir versuchen, dein Rad bis Mittwoch, 06\. Januar 2027, 15:00 Uhr/);
  // Späterer Wunsch: nur der Wunsch, keine 48 Stunden
  assert.doesNotMatch(mail('2027-01-11 15:00'), /48 Stunden/);
});
