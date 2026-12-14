#!/usr/bin/env node
/**
 * Auswertung des Schattenbetriebs (#7).
 * Aufruf: node scripts/spoxhub-shadow-report.js [protokoll.jsonl]
 */
const fs = require('fs');
const { LOG_FILE } = require('../lib/spoxhub-shadow');

function summarize(entries) {
  const out = { results: {}, months: { total: 0, equal: 0 }, slots: { total: 0, equal: 0, noOverlap: 0 }, days: {}, errors: {} };
  const latest = new Map(); // je Tag und Ort zählt der jüngste Monatsvergleich

  for (const e of entries) {
    out.results[e.result] = (out.results[e.result] || 0) + 1;
    if (e.result !== 'ok') {
      out.errors[e.error] = (out.errors[e.error] || 0) + 1;
      continue;
    }
    const equal = e.onlyEtermin.length === 0 && e.onlySpoxhub.length === 0;
    const bucket = e.kind === 'month' ? out.months : out.slots;
    bucket.total++;
    if (equal) bucket.equal++;
    if (e.kind === 'month') {
      const key = d => `${d} ${e.locationType}`;
      for (const d of e.both) latest.set(key(d), 'beide');
      for (const d of e.onlyEtermin) latest.set(key(d), 'nur eTermin');
      for (const d of e.onlySpoxhub) latest.set(key(d), 'nur SpoxHub');
    } else if (e.both.length === 0 && !equal) {
      bucket.noOverlap++;
    }
  }
  for (const d of [...latest.keys()].sort()) out.days[d] = latest.get(d);
  return out;
}

function parse(text) {
  return text.split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; } // abgeschnittene Zeile
  });
}

if (require.main === module) {
  const file = process.argv[2] || LOG_FILE;
  if (!fs.existsSync(file)) {
    console.error(`Kein Protokoll: ${file}`);
    process.exit(1);
  }
  const s = summarize(parse(fs.readFileSync(file, 'utf8')));
  console.log('Vergleiche:', s.results);
  console.log(`Monate: ${s.months.equal} von ${s.months.total} gleich`);
  console.log(`Tage mit Uhrzeiten: ${s.slots.equal} von ${s.slots.total} gleich, ${s.slots.noOverlap} ohne gemeinsame Uhrzeit`);
  if (Object.keys(s.errors).length) console.log('Fehler:', s.errors);
  console.log('\nBuchbare Tage, Stand des letzten Vergleichs:');
  for (const [day, state] of Object.entries(s.days)) console.log(`  ${day}  ${state}`);
}

module.exports = { summarize, parse };
