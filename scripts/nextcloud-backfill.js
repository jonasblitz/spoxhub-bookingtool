/**
 * Nextcloud-Backfill (I1) — einmalig alle Airtable-`Customers` in das Nextcloud-
 * Adressbuch `kunden-1` upserten (via n8n-Webhook `nc-contact-upsert`).
 *
 * Idempotent: der Webhook mergt über die (normalisierte) Telefonnummer. Mehrfache
 * Läufe sind unkritisch. Kontakte OHNE Telefon werden übersprungen (Pflicht-Key).
 *
 * Nutzung:
 *   node scripts/nextcloud-backfill.js --dry-run          # nur anzeigen
 *   node scripts/nextcloud-backfill.js --dry-run --limit=5
 *   node scripts/nextcloud-backfill.js                    # echt senden
 *
 * Braucht in der .env: AIRTABLE_TOKEN/BASE_ID/CUSTOMERS_TABLE,
 *   N8N_CONTACT_WEBHOOK_URL, N8N_CONTACT_WEBHOOK_SECRET.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const DRY = process.argv.includes('--dry-run');
const limArg = process.argv.find(a => a.startsWith('--limit='));
const LIMIT = limArg ? parseInt(limArg.split('=')[1], 10) : Infinity;
const THROTTLE_MS = parseInt(process.env.BACKFILL_THROTTLE_MS || '200', 10);

const base = process.env.AIRTABLE_BASE_ID;
const tbl = process.env.AIRTABLE_CUSTOMERS_TABLE;
const tok = process.env.AIRTABLE_TOKEN;
const url = process.env.N8N_CONTACT_WEBHOOK_URL;
const secret = process.env.N8N_CONTACT_WEBHOOK_SECRET;

/** Airtable-Customer-Record → nc-contact-upsert-Payload. */
function mapPayload(f) {
  const hasAlt = !!(f.RechnungStrasse || f.RechnungFirma);
  const p = {
    vorname: f.Vorname || '',
    nachname: f.Nachname || '',
    telefon: f.Mobil || ''
  };
  if (f.RechnungFirma) p.firma = f.RechnungFirma;
  if (f.Email) p.email = f.Email;
  if (f.Strasse || f.PLZ || f.Ort) {
    p.zuhause = { strasse: f.Strasse || '', plz: f.PLZ || '', ort: f.Ort || '' };
  }
  if (hasAlt) {
    p.rechnung = { strasse: f.RechnungStrasse || '', plz: f.RechnungPlz || '', ort: f.RechnungOrt || '' };
  }
  return p;
}

async function listAllCustomers() {
  const out = [];
  let offset;
  do {
    const u = new URL(`https://api.airtable.com/v0/${base}/${tbl}`);
    u.searchParams.set('pageSize', '100');
    if (offset) u.searchParams.set('offset', offset);
    const r = await fetch(u, { headers: { Authorization: `Bearer ${tok}` } });
    const d = await r.json();
    if (d.error) throw new Error('Airtable: ' + JSON.stringify(d.error));
    out.push(...d.records);
    offset = d.offset;
  } while (offset);
  return out;
}

async function postContact(payload) {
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
  if (!base || !tbl || !tok) { console.log('❌ Airtable nicht konfiguriert.'); process.exit(1); }
  if (!DRY && (!url || !secret)) { console.log('❌ N8N_CONTACT_WEBHOOK_URL/SECRET fehlt.'); process.exit(1); }

  console.log(`\n📇 Nextcloud-Backfill${DRY ? '  [DRY-RUN]' : ''} — ${new Date().toISOString()}`);
  const recs = await listAllCustomers();
  console.log(`${recs.length} Kontakte in Airtable geladen.\n`);

  let ok = 0, created = 0, updated = 0, failed = 0, skipped = 0, i = 0;
  for (const rec of recs) {
    if (i >= LIMIT) break;
    const f = rec.fields;
    const who = `${f.Vorname || ''} ${f.Nachname || ''} <${f.Email || '?'}> ${f.Mobil || '—'}`.trim();
    if (!f.Mobil) { skipped++; console.log(`  ⏭️  kein Telefon: ${who}`); continue; }
    i++;
    const payload = mapPayload(f);
    if (DRY) {
      if (i <= 5 || i % 50 === 0) console.log(`  [${i}] WÜRDE: ${who}`);
      ok++;
      continue;
    }
    try {
      const { status, body } = await postContact(payload);
      if (status === 200 && body && body.ok) {
        ok++;
        if (body.action === 'created') created++;
        else if (body.action === 'updated') updated++;
        if (i <= 3 || i % 25 === 0) console.log(`  [${i}] ${body.action || 'ok'}: ${who}`);
      } else {
        failed++;
        console.log(`  [${i}] ❌ ${status}: ${who} — ${JSON.stringify(body).slice(0, 140)}`);
      }
    } catch (e) {
      failed++;
      console.log(`  [${i}] ❌ ${e.message}: ${who}`);
    }
    if (THROTTLE_MS) await new Promise(r => setTimeout(r, THROTTLE_MS));
  }

  console.log(`\nFertig. verarbeitet=${i} ok=${ok} (created=${created}, updated=${updated}) failed=${failed} übersprungen=${skipped}`);
})().catch(e => { console.error('fatal:', e.message); process.exit(1); });
