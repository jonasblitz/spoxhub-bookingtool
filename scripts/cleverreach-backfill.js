/**
 * CleverReach-Backfill (I4) — einmalig Bestandskund:innen MIT Newsletter-Einwilligung
 * in die CleverReach-Liste „Kunden" upserten (via n8n-Webhook, `opt_in:true`).
 *
 * Einwilligung = mindestens EINE Buchung mit `NewsletterOptIn = true` (Airtable
 * `Bookings`). E-Mail/Name kommen über die verknüpfte `Customers`-Zeile.
 * Deduplizierung per E-Mail. Idempotent (Upsert). Kontakte ohne E-Mail → skip.
 *
 * Nutzung:
 *   node scripts/cleverreach-backfill.js --dry-run
 *   node scripts/cleverreach-backfill.js --dry-run --limit=5
 *   node scripts/cleverreach-backfill.js            # echt senden (opt_in:true!)
 *
 * .env: AIRTABLE_TOKEN/BASE_ID/BOOKINGS_TABLE/CUSTOMERS_TABLE,
 *   N8N_NEWSLETTER_WEBHOOK_URL, N8N_NEWSLETTER_WEBHOOK_SECRET (oder _CONTACT_ als Fallback).
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const DRY = process.argv.includes('--dry-run');
const limArg = process.argv.find(a => a.startsWith('--limit='));
const LIMIT = limArg ? parseInt(limArg.split('=')[1], 10) : Infinity;
const THROTTLE_MS = parseInt(process.env.BACKFILL_THROTTLE_MS || '200', 10);

const base = process.env.AIRTABLE_BASE_ID;
const tok = process.env.AIRTABLE_TOKEN;
const bookingsTbl = process.env.AIRTABLE_BOOKINGS_TABLE;
const customersTbl = process.env.AIRTABLE_CUSTOMERS_TABLE;
const url = process.env.N8N_NEWSLETTER_WEBHOOK_URL;
const secret = process.env.N8N_NEWSLETTER_WEBHOOK_SECRET || process.env.N8N_CONTACT_WEBHOOK_SECRET;

async function airtableList(tbl, params = {}) {
  const out = [];
  let offset;
  do {
    const u = new URL(`https://api.airtable.com/v0/${base}/${tbl}`);
    u.searchParams.set('pageSize', '100');
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (offset) u.searchParams.set('offset', offset);
    const r = await fetch(u, { headers: { Authorization: `Bearer ${tok}` } });
    const d = await r.json();
    if (d.error) throw new Error(`Airtable ${tbl}: ${JSON.stringify(d.error)}`);
    out.push(...d.records);
    offset = d.offset;
  } while (offset);
  return out;
}

async function postRecipient(payload) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': secret },
    body: JSON.stringify(payload)
  });
  const t = await r.text();
  let j = null;
  try { j = t ? JSON.parse(t) : null; } catch { /* kein JSON */ }
  return { status: r.status, body: j };
}

(async () => {
  if (!base || !tok || !bookingsTbl || !customersTbl) { console.log('❌ Airtable nicht konfiguriert.'); process.exit(1); }
  if (!DRY && (!url || !secret)) { console.log('❌ Newsletter-Webhook URL/Secret fehlt.'); process.exit(1); }

  console.log(`\n📨 CleverReach-Backfill${DRY ? '  [DRY-RUN]' : ''} — ${new Date().toISOString()}`);

  // 1. Buchungen mit Newsletter-Einwilligung → verknüpfte Customer-IDs sammeln,
  //    plus je Kund:in das FRÜHESTE Opt-in-Buchungsdatum (= Einwilligungsdatum).
  const bookings = await airtableList(bookingsTbl, { filterByFormula: '{NewsletterOptIn}' });
  const customerIds = new Set();
  const regByCustomer = new Map(); // customerId → früheste Opt-in-Buchung CreatedAt (ISO)
  for (const b of bookings) {
    const link = b.fields.Customer;
    const created = b.fields.CreatedAt; // ISO-String
    if (!Array.isArray(link)) continue;
    for (const id of link) {
      customerIds.add(id);
      if (created) {
        const prev = regByCustomer.get(id);
        if (!prev || created < prev) regByCustomer.set(id, created);
      }
    }
  }
  console.log(`${bookings.length} Buchungen mit Opt-in → ${customerIds.size} eindeutige Kund:innen.`);

  // 2. Customers-Map (recordId → fields).
  const customers = await airtableList(customersTbl);
  const byId = new Map(customers.map(c => [c.id, c.fields]));

  // 3. Ziel-Liste dedupliziert nach E-Mail.
  const seen = new Set();
  const targets = [];
  let noEmail = 0, testSkipped = 0;
  for (const id of customerIds) {
    const f = byId.get(id);
    const email = (f?.Email || '').trim().toLowerCase();
    if (!email) { noEmail++; continue; }
    // DEV-Testbuchungen NICHT in den Newsletter — kein echter Consent. Der Code
    // markiert DEV-Buchungen zuverlässig mit „[DEV-TEST]" im Vornamen.
    if (/\[DEV-TEST\]/i.test(`${f.Vorname || ''} ${f.Nachname || ''}`)) { testSkipped++; continue; }
    if (seen.has(email)) continue;
    seen.add(email);
    // Anmeldedatum: frühestes Opt-in-Buchungsdatum, sonst Customer.CreatedAt.
    const regIso = regByCustomer.get(id) || f.CreatedAt || null;
    targets.push({ f, registered: regIso ? String(regIso).slice(0, 10) : null });
  }
  console.log(`${targets.length} Empfänger mit E-Mail (ohne E-Mail: ${noEmail}, Testdaten übersprungen: ${testSkipped}).\n`);

  let ok = 0, failed = 0, i = 0;
  for (const { f, registered } of targets) {
    if (i >= LIMIT) break;
    i++;
    const who = `${f.Vorname || ''} ${f.Nachname || ''} <${f.Email}>${registered ? ' seit ' + registered : ''}`.trim();
    const payload = {
      email: f.Email,
      vorname: f.Vorname || '',
      nachname: f.Nachname || '',
      anrede: f.Anrede || '',
      telefon: f.Mobil || '',
      opt_in: true,               // Bestand mit dokumentierter Einwilligung
      tags: ['bestandskunde']
    };
    if (registered) payload.registered = registered; // Anmeldedatum aus Airtable
    if (DRY) {
      if (i <= 5 || i % 25 === 0) console.log(`  [${i}] WÜRDE (opt_in:true): ${who}`);
      ok++;
      continue;
    }
    try {
      const { status, body } = await postRecipient(payload);
      const cr = body?.cleverreach_status;
      if (status === 200 && body && body.ok && (cr === undefined || (cr >= 200 && cr < 300))) {
        ok++;
        if (i <= 3 || i % 25 === 0) console.log(`  [${i}] ok: ${who}`);
      } else {
        failed++;
        console.log(`  [${i}] ❌ http=${status} cr=${cr} ${who} — ${JSON.stringify(body).slice(0, 140)}`);
      }
    } catch (e) {
      failed++;
      console.log(`  [${i}] ❌ ${e.message}: ${who}`);
    }
    if (THROTTLE_MS) await new Promise(r => setTimeout(r, THROTTLE_MS));
  }

  console.log(`\nFertig. verarbeitet=${i} ok=${ok} failed=${failed}`);
})().catch(e => { console.error('fatal:', e.message); process.exit(1); });
