#!/usr/bin/env node
/**
 * cleanup-dev-appointments.js
 *
 * Findet und löscht alle DEV-Testtermine in eTermin — erkennbar am
 * `[DEV-TEST]`-Präfix im Namen (gesetzt von routes/api-booking.js, wenn
 * APP_ENV=dev). Durchsucht alle Kalender über einen konfigurierbaren Zeitraum.
 *
 * NUTZUNG (auf dem Server, aus dem Projektverzeichnis):
 *   node scripts/cleanup-dev-appointments.js            # Dry-Run (zeigt nur)
 *   node scripts/cleanup-dev-appointments.js --delete   # löscht wirklich
 *   node scripts/cleanup-dev-appointments.js --delete --days 400
 *
 * Braucht die eTermin-Keys aus der .env (ETERMIN_PUBLIC_KEY/PRIVATE_KEY).
 * Läuft absichtlich unabhängig von APP_ENV — kann auch auf PROD laufen, um
 * versehentlich dort gelandete Testtermine zu bereinigen.
 */

require('dotenv').config();
const et = require('../lib/etermin');

const DELETE = process.argv.includes('--delete');
const daysArg = process.argv.indexOf('--days');
const DAYS = daysArg > -1 ? Number(process.argv[daysArg + 1]) || 400 : 400;
const MARKER = /\[DEV-TEST\]/i;

function fmt(d) { return d.toISOString().slice(0, 10); }

(async () => {
  const now = new Date();
  const from = fmt(new Date(now.getTime() - 30 * 86400e3));      // 30 Tage zurück
  const to   = fmt(new Date(now.getTime() + DAYS * 86400e3));    // DAYS voraus

  const cals = await et.listCalendars();
  console.log(`[cleanup] ${DELETE ? 'LÖSCHE' : 'DRY-RUN'} · Zeitraum ${from} … ${to} · ${cals.length} Kalender\n`);

  let found = 0, deleted = 0, failed = 0;
  for (const cal of cals) {
    const calId = cal.CalendarID ?? cal.id ?? cal.ID;
    const calName = cal.CalendarName || cal.Name || String(calId);
    if (!calId) continue;
    const apts = await et.getAppointments(calId, from, to).catch(e => {
      console.warn(`  [warn] Kalender ${calId}: ${e.message}`);
      return [];
    });
    const testApts = (apts || []).filter(a =>
      MARKER.test(String(a.FirstName || '')) ||
      MARKER.test(String(a.LastName || '')) ||
      MARKER.test(String(a.Notes || ''))
    );
    for (const a of testApts) {
      found++;
      const label = `${calName} · ${a.StartDateTime} · ${a.FirstName || ''} ${a.LastName || ''} · ${a.Email || ''}`;
      if (!DELETE) {
        console.log(`  [dry] ${label}`);
        continue;
      }
      try {
        await et.deleteAppointment(a.ExternalID || a.ID);
        deleted++;
        console.log(`  [del] ${label}`);
      } catch (e) {
        failed++;
        console.warn(`  [FAIL] ${label} → ${e.message}`);
      }
    }
  }

  console.log(`\n[cleanup] gefunden: ${found}` +
    (DELETE ? ` · gelöscht: ${deleted} · fehlgeschlagen: ${failed}` : ' (Dry-Run — nichts gelöscht; mit --delete ausführen)'));
})().catch(e => { console.error('[cleanup] FATAL', e.message); process.exit(1); });
