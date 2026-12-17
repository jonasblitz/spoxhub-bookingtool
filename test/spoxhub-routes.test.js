// Ablauf Verfügbarkeit → Slots → Reservierung → Buchung gegen ein nachgebautes SpoxHub.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const calls = [];
let confirmStatus = 201;
let fake, app, base;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: raw ? JSON.parse(raw) : null, auth: req.headers.authorization, address: req.headers['x-service-address'] });
      if (req.headers.authorization !== 'Bearer test-key') return send(res, 401, { ok: false, error: { message: 'nope' } });
      if (u.pathname === '/v1/booking/services') return send(res, 200, { ok: true, data: { services: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Inspektion', airtable_id: 'recInsp' }] } });
      if (u.pathname === '/v1/booking/availability') return send(res, 200, { ok: true, data: { days: [{ date: '2026-12-15', available: true, slot_count: 2 }], express_disabled: false } });
      if (u.pathname === '/v1/booking/slots') return send(res, 200, { ok: true, data: { date: '2026-12-15', service_minutes: 75, slots: [{ start: '2026-12-15T08:00:00.000Z', end: '2026-12-15T09:15:00.000Z', start_local: '09:00', end_local: '10:15', label: '09:00 Uhr' }] } });
      if (u.pathname === '/v1/booking/holds' && req.method === 'POST') return send(res, 201, { ok: true, data: { hold_id: '22222222-2222-4222-8222-222222222222', expires_at: '2026-12-15T07:00:00Z', price: {} } });
      if (u.pathname.startsWith('/v1/booking/holds/') && req.method === 'DELETE') return send(res, 200, { ok: true, data: { released: true } });
      if (u.pathname === '/v1/booking/confirm') {
        if (confirmStatus === 409) return send(res, 409, { ok: false, error: { message: 'belegt', code: 'belegt' } });
        return send(res, 201, { ok: true, data: { order_id: 'o1', order_number: 'A-1001', appointment_id: 'ap1', replayed: false } });
      }
      send(res, 404, { ok: false, error: { message: 'nicht da' } });
    });
  });
  await new Promise(r => fake.listen(0, r));
  process.env.BOOKING_BACKEND = 'spoxhub';
  process.env.SPOXHUB_API_URL = `http://127.0.0.1:${fake.address().port}`;
  process.env.SPOXHUB_API_KEY = 'test-key';
  process.env.TEST_VOUCHER_CODES = 'TESTCODE';
  delete process.env.ETERMIN_PUBLIC_KEY;

  app = express();
  app.use(express.json());
  app.use('/api/etermin', require('../routes/api-etermin'));
  app.use('/api/booking', require('../routes/api-booking'));
  await new Promise(r => { app = app.listen(0, r); });
  base = `http://127.0.0.1:${app.address().port}`;
});

after(() => { fake.close(); app.close(); });

const last = path => [...calls].reverse().find(c => c.path === path);

test('Verfügbarkeit kommt aus SpoxHub, Monat und Leistung übersetzt', async () => {
  const r = await fetch(`${base}/api/etermin/availability?year=2026&month=12&duration=90&services=recInsp:2&locationType=werkstatt`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), [{ date: '2026-12-15', available: true, slotCount: 2 }]);
  const c = last('/v1/booking/availability');
  assert.equal(c.query.from, '2026-12-01');
  assert.equal(c.query.to, '2026-12-31');
  assert.equal(c.query.services, '11111111-1111-4111-8111-111111111111:2');
  assert.equal(c.query.location_type, 'werkstatt');
  assert.equal(c.query.address, undefined);
});

test('Slots im HH:MM-Format', async () => {
  const r = await fetch(`${base}/api/etermin/slots?date=2026-12-15&duration=90&services=recInsp&locationType=mobil`, {
    headers: { 'X-Service-Address': encodeURIComponent('Teststr. 5, 10115 Berlin') }
  });
  assert.deepEqual(await r.json(), [{ start: '09:00', end: '10:15', label: '09:00 Uhr' }]);
  const c = last('/v1/booking/slots');
  assert.equal(c.query.address, undefined); // nicht in der URL (Zugriffs-Logs)
  assert.equal(decodeURIComponent(c.address), 'Teststr. 5, 10115 Berlin');
});

test('Unbekannte Leistung → 400 statt leerem Kalender', async () => {
  const r = await fetch(`${base}/api/etermin/slots?date=2026-12-15&services=recGibtsNicht`);
  assert.equal(r.status, 400);
});

test('reserve-slot legt einen SpoxHub-Hold an', async () => {
  const r = await fetch(`${base}/api/booking/reserve-slot`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slot: { date: '2026-12-15', start: '09:00', end: '10:15' }, services: [{ id: 'recInsp', quantity: 1 }], locationType: 'werkstatt' })
  });
  const j = await r.json();
  assert.equal(j.success, true);
  assert.equal(j.reservationId, '22222222-2222-4222-8222-222222222222');
  const c = last('/v1/booking/holds');
  assert.equal(c.body.start, '2026-12-15T08:00:00.000Z');
  assert.equal(c.body.end, '2026-12-15T09:15:00.000Z');
  assert.deepEqual(c.body.services, [{ service_id: '11111111-1111-4111-8111-111111111111', quantity: 1 }]);
});

const bookingState = () => ({
  selectedSlot: { date: '2026-12-15', start: '09:00', end: '10:15' },
  selectedServices: [{ id: 'recInsp', name: 'Inspektion', quantity: 1, eterminId: '1' }],
  reservation: { id: '22222222-2222-4222-8222-222222222222' },
  locationType: 'werkstatt',
  customer: { vorname: 'Max', name: 'Test', email: 'max@example.org', mobil: '01701234567' },
  bike: { marke: 'Cube' },
  payment: { method: 'voucher', code: 'testcode' },
  problemDescription: 'Kette springt'
});

test('confirm bucht über SpoxHub mit dem Hold', async () => {
  confirmStatus = 201;
  const r = await fetch(`${base}/api/booking/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bookingState())
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.bookingId, 'A-1001');
  const c = last('/v1/booking/confirm');
  assert.equal(c.body.hold_id, '22222222-2222-4222-8222-222222222222');
  assert.equal(c.body.is_test, true);
  assert.equal(c.body.payment.provider, 'voucher');
  assert.equal(c.body.description, 'Kette springt');
});

test('confirm: Slot belegt → 409 an den Kunden', async () => {
  confirmStatus = 409;
  // Neuer Gutscheincode = neuer Idempotenz-Schlüssel (der erste Lauf ist 10 Min gecacht).
  process.env.TEST_VOUCHER_CODES = 'TESTCODE,ZWEI';
  const st = bookingState();
  st.payment = { method: 'voucher', code: 'ZWEI' };
  const r = await fetch(`${base}/api/booking/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(st)
  });
  assert.equal(r.status, 409);
});

test('Ungültiger Gutschein → 400 (früher Absturz wegen res)', async () => {
  const st = bookingState();
  st.payment = { method: 'voucher', code: 'FALSCH' };
  const r = await fetch(`${base}/api/booking/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(st)
  });
  assert.equal(r.status, 400);
});
