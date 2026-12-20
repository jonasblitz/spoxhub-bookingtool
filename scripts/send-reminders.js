/**
 * Termin-Erinnerungen (24 h vorher) — eigener Mailversand statt eTermin.
 *
 * Liest die echten Termine direkt aus eTermin (alle aktiven Kalender), wählt die,
 * deren Start in den nächsten REMINDER_WINDOW_HOURS liegt (Default 24 h), und
 * verschickt je Termin genau EINE Erinnerung. Doppelversand-Schutz über eine
 * lokale JSON-Datei (data/reminders-sent.json), gekeyt auf die eTermin-Termin-ID.
 *
 * Idempotent bei jeder Cron-Frequenz: die erste Ausführung, nachdem ein Termin
 * ins 24-h-Fenster rutscht, verschickt die Erinnerung; danach nie wieder.
 *
 * Cron (PROD; stündlich reicht, da idempotent):
 *   0 * * * * cd /opt/spoxhub/bookingTool && /usr/bin/node scripts/send-reminders.js >> /var/log/spoxhub-reminders.log 2>&1
 *
 * Übergang zu SpoxHub (SPOXHUB_MAILS=1): Termine, an die SpoxHub selbst erinnert
 * (GET /v1/booking/reminders, Spoxhub/spoxhub#1354), werden hier ausgelassen. Ist SpoxHub
 * nicht erreichbar, erinnert dieses Skript wie bisher alle (lieber doppelt als gar nicht).
 *
 * Flags:
 *   --dry-run   nichts senden, nur anzeigen, was gesendet würde (kein Store-Write)
 *   --seed      Cutover: aktuelles 24-h-Fenster als „schon erinnert" markieren OHNE
 *               Versand. Einmalig beim Scharfschalten, damit nicht alle bereits
 *               nahen Termine (die eTermin evtl. schon erinnert hat) doppelt anschreiben.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const fs = require('fs');
const etermin = require('../lib/etermin');
const mailer = require('../lib/mailer');
const { loadCalendars } = require('../lib/calendars');
const { isAutoPauseApt } = require('../lib/auto-pause');
const spoxhub = require('../lib/spoxhub-booking');

const DRY_RUN = process.argv.includes('--dry-run');
const SEED = process.argv.includes('--seed');
const WINDOW_HOURS = parseInt(process.env.REMINDER_WINDOW_HOURS || '24', 10);
const STORE_PATH = path.join(__dirname, '..', 'data', 'reminders-sent.json');
const WORKSHOP_ADDRESS = process.env.WORKSHOP_ADDRESS || 'In unserer Werkstatt';

// ── Doppelversand-Store ──────────────────────────────────────────────────────
function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); }
  catch { return {}; }
}
function saveStore(store) {
  // Alte Einträge (> 7 Tage) ausmisten, damit die Datei nicht wächst.
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  const pruned = {};
  for (const [id, ts] of Object.entries(store)) {
    if (typeof ts === 'number' && ts >= cutoff) pruned[id] = ts;
  }
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(pruned));
}

// ── Helfer ───────────────────────────────────────────────────────────────────
/** eTermin-UTC-String ("YYYY-MM-DDTHH:MM:SS", ohne Z) → ms seit Epoch. */
function utcMs(s) {
  if (!s) return NaN;
  const iso = /[zZ]$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
  return new Date(iso).getTime();
}
/** eTermin escaped Kommas in Location als "\," — wieder entschärfen. */
function cleanLocation(s) {
  return String(s || '').replace(/\\,/g, ',').replace(/\s+/g, ' ').trim();
}

/** eTermin-Ortszeit ("YYYY-MM-DDTHH:MM…") → ms in gemeinsamer (naiver) Skala. */
function naiveMs(dt) {
  const p = mailer.parseLocal(dt);
  return p ? Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, 0) : NaN;
}

async function main() {
  const now = Date.now();
  const mode = DRY_RUN ? '  [DRY-RUN]' : SEED ? '  [SEED — kein Versand]' : '';
  console.log(`\n⏰ Termin-Erinnerungen — Fenster ${WINDOW_HOURS} h — ${new Date(now).toISOString()}${mode}`);

  if (!DRY_RUN && !SEED && !(await mailer.canSend())) {
    console.log('⚠️  Mailer nicht konfiguriert (keine SMTP-Config in Supabase/.env) — kein Versand. Abbruch.');
    return;
  }

  const calendars = (await loadCalendars().catch(() => []))
    .filter(c => (c.active ?? true));
  if (!calendars.length) { console.log('Keine aktiven Kalender.'); return; }

  const typeById = new Map(calendars.map(c => [Number(c.id), c.type || c.typ || 'mobil']));

  // Zeitraum: heute bis +2 Tage (deckt jedes 24-h-Fenster ab, unabhängig von der Uhrzeit).
  const startDate = new Date(now).toISOString().slice(0, 10);
  const endDate = new Date(now + 2 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  const store = loadStore();
  let considered = 0, sent = 0, failed = 0, alreadySent = 0, outOfWindow = 0, skipped = 0, bySpoxhub = 0;

  // Termine, an die SpoxHub erinnert, nicht noch einmal anschreiben.
  let spoxhubIds = new Set();
  if (spoxhub.spoxhubMails() && spoxhub.isConfigured()) {
    try {
      spoxhubIds = await spoxhub.getSpoxhubReminderIds({ from: now, to: now + 2 * 24 * 3600 * 1000 });
      console.log(`SpoxHub erinnert selbst an ${spoxhubIds.size} Termin(e) im Zeitraum.`);
    } catch (e) {
      console.warn(`⚠️  SpoxHub-Erinnerungen nicht abrufbar (${e.message}) — erinnere alle wie bisher.`);
    }
  }

  for (const cal of calendars) {
    const calId = Number(cal.id);
    let apts;
    try {
      const res = await etermin.getAppointments(calId, startDate, endDate);
      apts = Array.isArray(res) ? res : [];
    } catch (e) {
      console.warn(`[reminders] getAppointments(${calId}) failed:`, e.message);
      continue;
    }

    for (const a of apts) {
      // Nur echte Kundentermine: E-Mail vorhanden, kein Auto-Pause, nicht geblockt.
      const email = (a.Email || '').trim();
      if (!email) { continue; }
      if (isAutoPauseApt(a)) { continue; }
      if (a.BlockedApp === true) { continue; }
      // DEV-Testbuchungen NICHT erinnern (Markierung im Vornamen/Notes).
      if (/\[DEV-TEST\]/.test((a.FirstName || '') + (a.Notes || ''))) { skipped++; continue; }

      const startMs = utcMs(a.StartDateTimeUTC || a.StartDateTime);
      if (isNaN(startMs)) { continue; }
      const hoursAhead = (startMs - now) / 3600000;
      considered++;

      // Fenster: Start liegt in der Zukunft und innerhalb der nächsten WINDOW_HOURS.
      if (hoursAhead <= 0 || hoursAhead > WINDOW_HOURS) { outOfWindow++; continue; }

      const id = String(a.ID || a.ExternalID || `${calId}:${a.StartDateTime}`);
      if (store[id]) { alreadySent++; continue; }
      if ((a.ID && spoxhubIds.has(String(a.ID))) || (a.ExternalID && spoxhubIds.has(String(a.ExternalID)))) {
        bySpoxhub++;
        continue;
      }

      // <24h vor Termin gebucht? Dann war die Buchung selbst schon der „Vorlauf"
      // und die Bestätigung deckt den Hinweis ab → keine separate Erinnerung
      // (sonst käme sie kurz nach der Bestätigung, ggf. mit falschem „morgen").
      const createdMs = naiveMs(a.CreationDate);
      if (!isNaN(createdMs)) {
        const leadH = (naiveMs(a.StartDateTime) - createdMs) / 3600000;
        if (leadH < WINDOW_HOURS) {
          if (!DRY_RUN && !SEED) store[id] = now; // als erledigt markieren
          skipped++;
          console.log(`  ⏭️  <${WINDOW_HOURS}h gebucht (Vorlauf ${leadH.toFixed(1)}h) → keine Erinnerung: ${email}`);
          continue;
        }
      }

      const type = typeById.get(calId) || 'mobil';
      const isWerkstatt = type === 'werkstatt';
      const data = {
        to: email,
        salutation: a.Salutation,
        firstName: a.FirstName,
        lastName: a.LastName,
        start: a.StartDateTime,
        end: a.EndDateTime,
        locationType: isWerkstatt ? 'werkstatt' : 'mobil',
        locationText: isWerkstatt ? WORKSHOP_ADDRESS : cleanLocation(a.Location),
        servicesText: a.ServicesText,
        bikeBrand: a.Additional1,
        bikeModel: a.Additional2
      };

      const when = `${a.StartDateTime} (${cal.name || calId}, in ${hoursAhead.toFixed(1)} h)`;
      if (DRY_RUN) {
        console.log(`  WÜRDE SENDEN → ${email}  ${when}`);
        sent++;
        continue;
      }
      if (SEED) {
        store[id] = now;
        skipped++;
        console.log(`  ⏭️  seed (kein Versand) → ${email}  ${when}`);
        continue;
      }

      const r = await mailer.sendBookingReminder(data);
      if (r.ok) {
        store[id] = now;
        sent++;
        console.log(`  ✅ ${email}  ${when}`);
      } else {
        failed++;
        console.log(`  ❌ ${email}  ${when} — ${r.error}`);
      }
    }
  }

  if (!DRY_RUN) saveStore(store);

  console.log(`\nFertig. betrachtet=${considered} gesendet=${sent} fehlgeschlagen=${failed} bereits=${alreadySent} außerhalb=${outOfWindow} übersprungen=${skipped} spoxhub=${bySpoxhub}`);
}

main().catch(e => { console.error('[reminders] fatal:', e); process.exit(1); });
