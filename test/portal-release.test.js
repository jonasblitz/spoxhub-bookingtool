// Freigabe eines Termins aus SpoxHub: löscht nur den eTermin-Eintrag, immer ohne Kundenmail.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const REF = '99c2c8b2-6746-4ad9-a975-ce0ca6efcbde';
const realFetch = global.fetch;
let app, base;
let calls = [];
let status = 200;

before(async () => {
  process.env.PORTAL_API_TOKEN = 'test-token';
  process.env.ETERMIN_PUBLIC_KEY = 'pub';
  process.env.ETERMIN_PRIVATE_KEY = 'priv';
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, options);
    calls.push({ url: String(url), method: options.method });
    return new Response(status === 200 ? '{}' : 'Fehler', { status, headers: { 'Content-Type': 'application/json' } });
  };
  const server = express();
  server.use(express.json());
  server.use('/api/portal', require('../routes/api-portal'));
  await new Promise(r => { app = server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${app.address().port}/api/portal/appointments`;
});

after(() => { global.fetch = realFetch; app.close(); });

const release = (id, token = 'test-token') => fetch(`${base}/${id}/release`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });

test('löscht den Eintrag in eTermin ohne Mail und ohne Airtable', async () => {
  calls = []; status = 200;
  const r = await release(REF);
  assert.deepEqual(await r.json(), { ok: true, deleted: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'DELETE');
  const u = new URL(calls[0].url);
  assert.equal(u.hostname, 'www.etermin.net');
  assert.equal(u.searchParams.get('externalid'), REF);
  assert.equal(u.searchParams.get('sendemail'), '0');
});

test('schon gelöscht gilt als freigegeben, andere Fehler nicht', async () => {
  status = 404;
  assert.deepEqual(await (await release(REF)).json(), { ok: true, deleted: false });
  status = 500;
  assert.equal((await release(REF)).status, 502);
});

test('lehnt Zahl-Kennungen und fehlende Anmeldung ab', async () => {
  calls = []; status = 200;
  assert.equal((await release('163449621')).status, 400);
  assert.equal((await release(REF, 'falsch')).status, 401);
  assert.equal(calls.length, 0);
});
