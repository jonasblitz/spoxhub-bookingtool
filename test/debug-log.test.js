const test = require('node:test');
const assert = require('node:assert');
const dbg = require('../lib/debug-log');

function env(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { fn(); } finally { for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } dbg._reset(); }
}

test('debug-log: nur mit BOOKING_DEBUG=1 und nie auf Prod', () => {
  env({ BOOKING_DEBUG: '1', APP_ENV: 'prod' }, () => assert.equal(dbg.isEnabled(), false));
  env({ BOOKING_DEBUG: '1', APP_ENV: undefined }, () => assert.equal(dbg.isEnabled(), false));
  env({ BOOKING_DEBUG: undefined, APP_ENV: 'dev' }, () => assert.equal(dbg.isEnabled(), false));
  env({ BOOKING_DEBUG: '1', APP_ENV: 'dev' }, () => assert.equal(dbg.isEnabled(), true));
});

test('debug-log: merkt Aufrufe, Geheimnisse nie', () => {
  env({ BOOKING_DEBUG: '1', APP_ENV: 'dev' }, () => {
    dbg.record({ channel: 'spoxhub', method: 'GET', url: '/v1/booking/slots?date=2026-12-22', headers: { Authorization: 'Bearer x', 'X-Service-Address': 'A' }, status: 200, response: { ok: true } });
    const [e] = dbg.since(0);
    assert.equal(e.headers.Authorization, '***');
    assert.equal(e.headers['X-Service-Address'], 'A');
    assert.equal(e.response, '{"ok":true}');
    assert.equal(dbg.since(e.id).length, 0);
  });
});
