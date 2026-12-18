// PayPal-Abbrüche landen im Server-Log, auch ohne Airtable (#22).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

let server, base;
const warnings = [];
const origWarn = console.warn;

before(async () => {
  delete process.env.AIRTABLE_TOKEN;
  delete process.env.AIRTABLE_SESSIONS_TABLE;
  console.warn = (...a) => warnings.push(a.join(' '));
  const app = express();
  app.use(express.json());
  app.use('/api/analytics', require('../routes/api-analytics'));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => { console.warn = origWarn; server.close(); });

const post = body => fetch(`${base}/api/analytics/abort`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

test('PayPal-Abbruch wird mit Stufe, Order und Browser geloggt', async () => {
  warnings.length = 0;
  const r = await post({
    sessionId: 'sess-1', reason: 'payment_failed', step: 'paypal_no_return',
    detail: { orderId: '5DU88', message: 'Tab wieder sichtbar nach 300 s', userAgent: 'FxiOS/161.1' }
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: false, skipped: true });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^\[payment-abort\] paypal_no_return reason=payment_failed session=sess-1/);
  assert.match(warnings[0], /order="5DU88"/);
  assert.match(warnings[0], /ua="FxiOS\/161\.1"/);
});

test('Ohne gültige PayPal-Stufe kein Zahlungs-Log (Geo-Abbruch unverändert)', async () => {
  warnings.length = 0;
  await post({ sessionId: 'sess-2', reason: 'outside_area', address: 'X' });
  await post({ sessionId: 'sess-3', reason: 'payment_failed', step: 'rm -rf /' });
  assert.equal(warnings.length, 0);
});

test('Lange Texte werden gekürzt', () => {
  const { paymentAbortLogLine } = require('../routes/api-analytics');
  const line = paymentAbortLogLine('s', 'payment_failed', 'paypal_error', { message: 'x'.repeat(5000) });
  assert.ok(line.length < 400);
});

test('sessionId und reason bleiben Pflicht', async () => {
  const r = await post({ step: 'paypal_cancel' });
  assert.equal(r.status, 400);
});
