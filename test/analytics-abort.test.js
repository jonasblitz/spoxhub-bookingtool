// PayPal-Abbrüche aus dem Bezahlschritt landen im Server-Log (Issue #22).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

let server, base;
const warnings = [];
const origWarn = console.warn;

before(async () => {
  delete process.env.AIRTABLE_API_KEY;
  delete process.env.AIRTABLE_TOKEN;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  const app = express();
  app.use(express.json());
  app.use('/api/analytics', require('../routes/api-analytics'));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => { console.warn = origWarn; server.close(); });

const post = body => fetch(`${base}/api/analytics/abort`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'User-Agent': 'FxiOS-Test' },
  body: JSON.stringify(body)
});

test('PayPal-Abbruch ohne Session wird trotzdem geloggt', async () => {
  const r = await post({ reason: 'paypal_no_return', orderId: 'ORDER1', detail: 'timeout' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, logged: true });
  const line = warnings.find(w => w.includes('paypal_no_return'));
  assert.ok(line, 'Logzeile fehlt');
  assert.match(line, /order=ORDER1/);
  assert.match(line, /detail="timeout"/);
  assert.match(line, /ua="FxiOS-Test"/);
});

test('Zeilenumbrüche im Detail werden nicht ins Log übernommen', async () => {
  await post({ reason: 'paypal_error', detail: 'a\nfake line' });
  const line = warnings.find(w => w.includes('paypal_error'));
  assert.ok(!line.includes('\n'));
});

test('andere Gründe brauchen weiter eine Session', async () => {
  const r = await post({ reason: 'outside_area' });
  assert.equal(r.status, 400);
});

test('ungültiger Grund wird abgelehnt', async () => {
  const r = await post({ reason: 'x; drop' });
  assert.equal(r.status, 400);
});
