#!/usr/bin/env node
/**
 * reconcile-payments — täglicher Abgleich, der "Orphan Captures" aufspürt:
 * Zahlungen, die eingezogen wurden, zu denen aber KEIN Termin/keine Buchung
 * existiert (Vorfall Battermann, Nov 2026).
 *
 * TEIL A (immer verfügbar): liest data/incidents.jsonl und listet OFFENE
 *   Vorfälle der letzten N Tage (capture-uncertain, booking-failure ohne
 *   erfolgten Refund). Braucht keine Sonderrechte.
 *
 * TEIL B (optional): PayPal-Reporting (Transaction Search) → jede eingegangene
 *   Zahlung ohne passende Airtable-Buchung (PayPalCaptureID) und ohne Refund
 *   wird als Orphan geflaggt. Braucht die PayPal-App-Permission
 *   "Transaction Search" (developer.paypal.com → App → Advanced options).
 *   Ohne die Permission läuft Teil A trotzdem und B meldet einen klaren Hinweis.
 *
 * Nutzung:  node scripts/reconcile-payments.js [--days=3] [--json]
 * Cron:     0 7 * * *  cd /opt/spoxhub/bookingTool && /usr/bin/node scripts/reconcile-payments.js >> /var/log/spoxhub-reconcile.log 2>&1
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const fs = require('fs');
const paypal = require('../lib/paypal');
const incidentLog = require('../lib/incident-log');

const args = process.argv.slice(2);
const DAYS = Number((args.find(a => a.startsWith('--days=')) || '').split('=')[1]) || 3;
const AS_JSON = args.includes('--json');
const sinceMs = Date.now() - DAYS * 864e5;

// ─── Teil A: lokale offene Incidents ──────────────────────────────────────
function readIncidents() {
  try {
    return fs.readFileSync(incidentLog.LOG_FILE, 'utf8')
      .split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}
function openIncidents() {
  return readIncidents().filter(e => {
    if ((Date.parse(e.ts || '') || 0) < sinceMs) return false;
    if (e.type === 'capture-uncertain') return true;
    if (e.type === 'booking-failure' && !(e.refund && e.refund.status === 'refunded')) return true;
    return false;
  });
}

// ─── Teil B: PayPal ↔ Airtable Sweep ──────────────────────────────────────
async function airtableBookingCaptureIds() {
  const token = process.env.AIRTABLE_TOKEN, base = process.env.AIRTABLE_BASE_ID;
  const table = process.env.AIRTABLE_BOOKINGS_TABLE || 'Bookings';
  if (!token || !base) throw new Error('Airtable-Env (AIRTABLE_TOKEN/AIRTABLE_BASE_ID) fehlt');
  const ids = new Set();
  let offset;
  do {
    const url = new URL(`https://api.airtable.com/v0/${base}/${encodeURIComponent(table)}`);
    url.searchParams.set('pageSize', '100');
    url.searchParams.append('fields[]', 'PayPalCaptureID');
    if (offset) url.searchParams.set('offset', offset);
    const j = await fetch(url, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
    if (j.error) throw new Error('Airtable: ' + JSON.stringify(j.error));
    (j.records || []).forEach(r => {
      const v = r.fields && r.fields.PayPalCaptureID;
      if (v) ids.add(String(v).trim());
    });
    offset = j.offset;
  } while (offset);
  return ids;
}

async function paypalTransactions() {
  const BASE = paypal.PAYPAL_API;
  const tok = await paypal.getAccessToken();
  const iso = d => new Date(d).toISOString().replace(/\.\d+Z$/, '-0000');
  const captures = [];
  const refundedRefs = new Set();
  let page = 1, totalPages = 1;
  do {
    const url = `${BASE}/v1/reporting/transactions?fields=all&page_size=500&page=${page}`
      + `&start_date=${encodeURIComponent(iso(sinceMs))}&end_date=${encodeURIComponent(iso(Date.now()))}`;
    const j = await fetch(url, { headers: { Authorization: `Bearer ${tok}` } }).then(r => r.json());
    if (j.name === 'NOT_AUTHORIZED') { const e = new Error('NOT_AUTHORIZED'); e.notAuthorized = true; throw e; }
    if (j.name) throw new Error(JSON.stringify(j).slice(0, 300));
    (j.transaction_details || []).forEach(t => {
      const i = t.transaction_info || {};
      const amt = i.transaction_amount && Number(i.transaction_amount.value);
      if (!(Number.isFinite(amt))) return;
      if (amt > 0 && i.transaction_id) {
        captures.push({ id: i.transaction_id, amount: amt, date: i.transaction_initiation_date, status: i.transaction_status });
      } else if (amt < 0 && i.paypal_reference_id) {
        // Refund/Reversal → Original-Capture gilt als erstattet.
        refundedRefs.add(String(i.paypal_reference_id).trim());
      }
    });
    totalPages = j.total_pages || 1;
    page++;
  } while (page <= totalPages);
  return { captures, refundedRefs };
}

(async () => {
  const report = {
    generatedAt: new Date().toISOString(), days: DAYS,
    openIncidents: openIncidents(), orphanCaptures: null, paypalSweep: 'skipped'
  };

  try {
    const [{ captures, refundedRefs }, booked] = await Promise.all([
      paypalTransactions(), airtableBookingCaptureIds()
    ]);
    report.orphanCaptures = captures.filter(c => !booked.has(c.id) && !refundedRefs.has(c.id));
    report.paypalSweep = 'ok';
  } catch (e) {
    report.paypalSweep = e.notAuthorized
      ? 'NOT_AUTHORIZED — PayPal-App-Permission "Transaction Search" aktivieren (developer.paypal.com → Apps & Credentials → App → Advanced options)'
      : 'error: ' + e.message;
  }

  if (AS_JSON) { console.log(JSON.stringify(report, null, 2)); return; }

  const o = report.openIncidents, orph = report.orphanCaptures;
  console.log(`[reconcile] ${report.generatedAt} — letzte ${DAYS} Tage`);
  console.log(`  Offene lokale Incidents: ${o.length}`);
  o.forEach(e => {
    const who = e.state && e.state.customer ? ` [${(e.state.customer.vorname || '')} ${(e.state.customer.name || '')}]` : '';
    console.log(`   - ${e.ts} ${e.type} (${e.severity || '?'}) order=${e.orderId || '-'} capture=${e.captureId || '-'}${who} err=${e.error || e.firstError || ''}`);
  });
  console.log(`  PayPal-Sweep: ${report.paypalSweep}`);
  if (Array.isArray(orph)) {
    console.log(`  Orphan-Captures (PayPal kassiert, keine Airtable-Buchung, kein Refund): ${orph.length}`);
    orph.forEach(c => console.log(`   - ${c.date} ${c.id} ${c.amount}€ status=${c.status}`));
  }
  const needs = o.length + (Array.isArray(orph) ? orph.length : 0);
  console.log(needs > 0 ? `  ⚠️  ${needs} Vorgang/Vorgänge brauchen Aufmerksamkeit.` : `  ✅ Nichts zu tun.`);
})().catch(e => { console.error('[reconcile] fatal:', e.message); process.exit(1); });
