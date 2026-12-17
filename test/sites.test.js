const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSites, resolveSite, checkBookable, loadSites } = require('../lib/sites');

const SITES = normalizeSites({
  sites: [
    { code: 'hamburg', name: 'Hamburg', default: true, onlineBooking: true, modes: ['mobil', 'werkstatt'] },
    { code: 'Bremen', name: 'Bremen', onlineBooking: false, modes: ['werkstatt', 'quatsch'] },
    { code: 'bremen', name: 'Doppelt' },
    { code: 'ungültig!', name: 'X' }
  ]
});

test('normalizeSites: Kürzel klein, Dubletten und ungültige raus, unbekannte Modi raus', () => {
  assert.deepEqual(SITES.map(s => s.code), ['hamburg', 'bremen']);
  assert.deepEqual(SITES[1].modes, ['werkstatt']);
  assert.equal(SITES[1].onlineBooking, false);
});

test('normalizeSites: ohne default wird der erste Standard', () => {
  const s = normalizeSites({ sites: [{ code: 'a' }, { code: 'b' }] });
  assert.equal(s[0].default, true);
});

test('resolveSite: leer = Standard, unbekannt = null', () => {
  assert.equal(resolveSite('', SITES).code, 'hamburg');
  assert.equal(resolveSite(null, SITES).code, 'hamburg');
  assert.equal(resolveSite('BREMEN', SITES).code, 'bremen');
  assert.equal(resolveSite('berlin', SITES), null);
});

test('checkBookable: Online-Buchung und Terminart je Standort', () => {
  assert.equal(checkBookable('hamburg', 'mobil', SITES), true);
  assert.equal(checkBookable(undefined, 'werkstatt', SITES), true);
  assert.match(checkBookable('hamburg', 'anderer_ort', SITES), /gibt es in Hamburg nicht/);
  assert.match(checkBookable('bremen', 'werkstatt', SITES), /noch nicht online/);
  assert.equal(checkBookable('berlin', 'werkstatt', SITES), 'Unbekannter Standort');
});

test('data/sites.json: Hamburg ist Standard und online buchbar', () => {
  const sites = loadSites();
  const hh = sites.find(s => s.code === 'hamburg');
  assert.ok(hh && hh.default && hh.onlineBooking);
  assert.deepEqual(sites.map(s => s.code), ['hamburg', 'bremen', 'syke']);
});

test('withDayBooking: Bremen (ohne eTermin) nur mit Tagesterminen online', () => {
  const { withDayBooking } = require('../lib/sites');
  const base = normalizeSites({ sites: [
    { code: 'hamburg', default: true, modes: ['mobil', 'werkstatt'] },
    { code: 'bremen', needsDayBooking: true, modes: ['werkstatt'] }
  ] });
  const off = withDayBooking(base, false);
  assert.deepEqual(off.map(s => [s.code, s.onlineBooking, s.dayBooking]), [['hamburg', true, false], ['bremen', false, false]]);
  const on = withDayBooking(base, true);
  assert.deepEqual(on.map(s => [s.code, s.onlineBooking, s.dayBooking]), [['hamburg', true, true], ['bremen', true, true]]);
});

test('fromSpoxhub: Standorte aus SpoxHub ins eigene Format', () => {
  const { fromSpoxhub } = require('../lib/sites');
  assert.equal(fromSpoxhub({ sites: [] }), null);
  const s = fromSpoxhub({ sites: [{ code: 'bremen', name: 'Bremen', online_booking: true, modes: ['werkstatt'], workshop_address: 'X 1', is_default: false }] });
  assert.equal(s[0].code, 'bremen');
  assert.equal(s[0].workshopAddress, 'X 1');
  assert.equal(s[0].default, true); // einziger Standort wird Standard
});
