const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-')), 'log.jsonl');
process.env.SPOXHUB_SHADOW_LOG = LOG;
process.env.ETERMIN_PUBLIC_KEY = 'test';
process.env.ETERMIN_PRIVATE_KEY = 'test';

// eTermin und Airtable ersetzen, bevor die Route geladen wird: kein Netzzugriff.
const etermin = require('../lib/etermin');
const calendars = require('../lib/calendars');
const CALS = [{ id: 1, aktiv: true, typ: 'werkstatt', prio: 1 }, { id: 2, aktiv: true, typ: 'mobil', prio: 2 }];
calendars.loadCalendars = async () => CALS;
calendars.getActiveWorkshopCalendars = async () => CALS.filter(c => c.typ === 'werkstatt');
etermin.getAvailableSlots = async () => [{ start: '09:00', end: '10:00' }, { start: '14:00', end: '15:00' }];
etermin.getMonthAvailability = async () => [
  { date: '2099-03-02', available: true, slotCount: 2 },
  { date: '2099-03-03', available: false, slotCount: 0 }
];

const shadow = require('../lib/spoxhub-shadow');
const { summarize, parse } = require('../scripts/spoxhub-shadow-report');
const express = require('express');

const UUID = '11111111-1111-4111-8111-111111111111';
let requests = [];
let reply = null;
let spoxhub, app, base;

const listen = handler => new Promise(resolve => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
});
const entries = () => (fs.existsSync(LOG) ? parse(fs.readFileSync(LOG, 'utf8')) : []);
async function waitForEntry(ms = 1000) {
  for (let i = 0; i < ms / 10 && entries().length === 0; i++) await new Promise(r => setTimeout(r, 10));
  return entries()[0];
}
const pause = ms => new Promise(r => setTimeout(r, ms));

test.before(async () => {
  spoxhub = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/v1/booking/services') return json({ services: [{ id: UUID, airtable_id: 'recInsp' }] })(req, res);
    requests.push({ url, auth: req.headers.authorization, address: req.headers['x-service-address'] });
    reply(req, res);
  });
  process.env.SPOXHUB_API_URL = `http://127.0.0.1:${spoxhub.address().port}/`;
  process.env.SPOXHUB_API_KEY = 'geheim';
  app = await listen(express().use('/api/etermin', require('../routes/api-etermin')));
  base = `http://127.0.0.1:${app.address().port}/api/etermin`;
});
test.after(() => {
  for (const s of [spoxhub, app]) { s.closeAllConnections(); s.close(); }
});
test.beforeEach(() => {
  process.env.SPOXHUB_SHADOW = '1';
  requests = [];
  reply = (req, res) => res.end('{}');
  fs.rmSync(LOG, { force: true });
});

const json = body => (req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, data: body })); };

test('Slots: protokolliert beide, nur eTermin, nur SpoxHub', async () => {
  reply = json({ service_minutes: 60, slots: [{ start_local: '09:00' }, { start_local: '11:00' }] });
  const res = await fetch(`${base}/slots?date=2099-03-02&duration=75&eligibleCalendarIds=1&services=recInsp:2`);
  assert.deepEqual((await res.json()).map(s => s.start), ['09:00', '14:00']);
  const e = await waitForEntry();
  assert.equal(e.result, 'ok');
  assert.deepEqual([e.both, e.onlyEtermin, e.onlySpoxhub], [['09:00'], ['14:00'], ['11:00']]);
  assert.equal(requests[0].url.pathname, '/v1/booking/slots');
  assert.equal(requests[0].url.searchParams.get('services'), `${UUID}:2`);
  assert.equal(requests[0].auth, 'Bearer geheim');
});

test('Monat: vergleicht buchbare Tage', async () => {
  reply = json({ days: [{ date: '2099-03-02', available: false }, { date: '2099-03-03', available: true }] });
  await (await fetch(`${base}/availability?year=2099&month=3&duration=75&services=recInsp`)).json();
  const e = await waitForEntry();
  assert.deepEqual([e.both, e.onlyEtermin, e.onlySpoxhub], [[], ['2099-03-02'], ['2099-03-03']]);
  assert.equal(requests[0].url.searchParams.get('from'), '2099-03-01');
  assert.equal(requests[0].url.searchParams.get('to'), '2099-03-31');
});

test('hängendes SpoxHub verzögert die Antwort an den Kunden nicht', async () => {
  reply = () => {}; // antwortet nie
  const t = Date.now();
  const res = await fetch(`${base}/slots?date=2099-03-04&duration=75&services=recInsp`);
  assert.equal((await res.json()).length, 2);
  assert.ok(Date.now() - t < 1000);
  const e = await waitForEntry(18000); // echter Timeout des Adapters nach 15 s
  assert.deepEqual([e.result, e.error], ['fehler', 'SpoxHub nicht erreichbar: Timeout']);
});

test('HTTP-Fehler von SpoxHub wird nur protokolliert', async () => {
  reply = (req, res) => { res.statusCode = 500; res.end('kaputt'); };
  const res = await fetch(`${base}/slots?date=2099-03-05&duration=75&services=recInsp`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 2);
  assert.equal((await waitForEntry()).status, 500);
});

test('mobil: Adresse geht an SpoxHub, aber nicht ins Protokoll', async () => {
  reply = json({ service_minutes: 60, slots: [{ start_local: '09:00' }] });
  const q = new URLSearchParams({ date: '2099-03-06', duration: 75, eligibleCalendarIds: 2, services: 'recInsp', locationType: 'mobil' });
  await (await fetch(`${base}/slots?${q}`, { headers: { 'X-Service-Address': encodeURIComponent('Teststr. 5, 20095 Hamburg') } })).json();
  const e = await waitForEntry();
  assert.equal(e.locationType, 'mobil');
  assert.equal(requests[0].url.searchParams.get('address'), null);
  assert.equal(decodeURIComponent(requests[0].address), 'Teststr. 5, 20095 Hamburg');
  assert.ok(!fs.readFileSync(LOG, 'utf8').includes('Teststr'));
});

test('ohne services (alte Seite im Browser) gibt es keinen Vergleich', async () => {
  const res = await fetch(`${base}/slots?date=2099-03-06&duration=75&serviceIds=623939`);
  assert.equal((await res.json()).length, 2);
  await pause(50);
  assert.equal(requests.length + entries().length, 0);
});

test('ohne SPOXHUB_SHADOW=1 gibt es keinen Aufruf', async () => {
  delete process.env.SPOXHUB_SHADOW;
  await (await fetch(`${base}/slots?date=2099-03-07&duration=75&services=recInsp`)).json();
  await pause(50);
  assert.equal(requests.length, 0);
  assert.equal(entries().length, 0);
});

const place = id => ({ items: [{ id, quantity: 1 }], locationType: 'werkstatt' });

test('unbekannte Leistung wird als Fehler protokolliert', async () => {
  await shadow.compareSlots({ date: '2099-03-08', duration: 75, place: place('recWeg'), eterminSlots: [] });
  assert.equal(requests.length, 0);
  assert.equal(entries()[0].code, 'unbekannte_leistung');
});

test('gleiche Anfrage wird nicht sofort wiederholt', async () => {
  reply = json({ service_minutes: 60, slots: [] });
  const job = { date: '2099-03-09', duration: 75, place: place('recInsp'), eterminSlots: [] };
  await shadow.compareSlots(job);
  await shadow.compareSlots(job);
  assert.equal(requests.length, 1);
});

test('Auswertung: je Tag zählt der jüngste Stand, kaputte Zeilen stören nicht', () => {
  const m = (onlyEtermin, both) => JSON.stringify({ kind: 'month', locationType: 'werkstatt', result: 'ok', onlyEtermin, both, onlySpoxhub: [] });
  const s = summarize(parse([m(['2099-01-02'], []), m([], ['2099-01-02']), '{"kaputt'].join('\n')));
  assert.deepEqual(s.days, { '2099-01-02 werkstatt': 'beide' });
  assert.deepEqual(s.months, { total: 2, equal: 1 });
});
