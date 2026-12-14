/**
 * Schattenbetrieb (#7): fragt SpoxHub nach denselben Terminen wie eTermin und
 * protokolliert die Unterschiede. Der Kunde sieht weiter nur eTermin.
 *
 * Läuft erst NACH der Antwort an den Kunden, wirft nie und ist ohne
 * SPOXHUB_SHADOW=1 aus.
 *
 * Protokoll: data/spoxhub-shadow.jsonl, ohne Adresse und Kundendaten.
 * Auswertung: node scripts/spoxhub-shadow-report.js
 */

const fs = require('fs');
const path = require('path');
const spoxhub = require('./spoxhub-booking');

const LOG_FILE = process.env.SPOXHUB_SHADOW_LOG
  || path.join(__dirname, '..', 'data', 'spoxhub-shadow.jsonl');
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const REPEAT_MS = 10 * 60 * 1000;  // gleiche Anfrage höchstens alle 10 Minuten
const MAX_INFLIGHT = 2;            // SpoxHub nicht zusätzlich belasten

const lastRun = new Map();
let inflight = 0;

const isEnabled = () => process.env.SPOXHUB_SHADOW === '1' && spoxhub.isConfigured();
const berlinToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

function log(entry) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) return;
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (err) {
    console.warn('[shadow] Protokoll nicht schreibbar:', err.message);
  }
}

/** Zwei Listen vergleichen: beide, nur eTermin, nur SpoxHub. */
function diff(etermin, spoxhubList) {
  const e = new Set(etermin);
  const s = new Set(spoxhubList);
  return {
    both: [...e].filter(x => s.has(x)).sort(),
    onlyEtermin: [...e].filter(x => !s.has(x)).sort(),
    onlySpoxhub: [...s].filter(x => !e.has(x)).sort()
  };
}

/**
 * Vergleich ausführen und protokollieren; gibt nie einen Fehler weiter.
 * `place` = { items, locationType, address } wie beim Adapter. Alte Seiten im
 * Browser schicken noch keine `items`, dann gibt es nichts zu vergleichen.
 */
async function run(kind, subject, place, job) {
  if (!isEnabled() || place.items.length === 0) return;
  const base = {
    kind,
    ...subject,
    locationType: spoxhub.normalizeLocationType(place.locationType),
    services: place.items.map(i => `${i.id}:${i.quantity}`).sort()
  };
  const key = JSON.stringify([base, place.address]);
  const now = Date.now();
  if (inflight >= MAX_INFLIGHT || now - (lastRun.get(key) || 0) < REPEAT_MS) return;
  for (const [k, t] of lastRun) if (now - t >= REPEAT_MS) lastRun.delete(k);
  lastRun.set(key, now);

  inflight++;
  try {
    log({ ...base, result: 'ok', ...(await job()), ms: Date.now() - now });
  } catch (err) {
    log({ ...base, result: 'fehler', status: err.status || 0, code: err.code || null, error: err.message });
  } finally {
    inflight--;
  }
}

/** Uhrzeiten eines Tages. `duration` ist die gepufferte Dauer aus dem Formular. */
function compareSlots({ date, duration, place, eterminSlots }) {
  return run('slots', { date, duration }, place, async () => {
    const slots = await spoxhub.getDaySlots({ date, ...place });
    return diff(eterminSlots.map(s => s.start), slots.map(s => s.start));
  });
}

/** Buchbare Tage eines Monats, erst ab morgen: heute bietet eTermin nie an. */
async function compareMonth({ year, month, duration, place, eterminDays }) {
  const today = berlinToday();
  const { from, to } = spoxhub.monthRange(year, month);
  if (to <= today) return;
  const open = days => days.filter(d => d.available && d.date > today).map(d => d.date);
  await run('month', { month: from.slice(0, 7), duration }, place, async () =>
    diff(open(eterminDays), open(await spoxhub.getMonthAvailability({ year, month, ...place }))));
}

module.exports = { isEnabled, compareSlots, compareMonth, LOG_FILE };
