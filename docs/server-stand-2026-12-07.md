# Server-Stand der Buchungs-App am 07.12.2026

Refs #6. Abgleich der beiden pm2-Apps auf dem Server (nur gelesen, nichts geändert):

| pm2-Name | Ordner | im Repo |
|---|---|---|
| `spoxhub-booking` | `/opt/spoxhub/bookingTool` | **ja** – dieser Stand ist jetzt im Repo |
| `spoxhub-booking-dev` | `/opt/spoxhub/bookingTool-dev` | nein – nur verglichen (unten) |

## Nicht übernommen (beide Ordner)

- `.env`, `.env.bak.*` – Secrets
- `node_modules/`, `uploads/` (1,3 GB Kundenfotos)
- `_backup-*/` – Sicherungskopien der Patch-Skripte (10 Ordner in Prod, 9 in Dev)
- `data/reminders-sent.json`, `data/incidents.jsonl` – Laufzeitdaten
- `.DS_Store`
- `scripts/analytics/auftraege.csv`, `scripts/analytics/sharepic_data.json`,
  `public/analyse-*.html`, `public/sp-*/` – generierte Auswertungen mit
  Geschäftszahlen (Umsatz, AW, Buchungen). Das Repo ist öffentlich.
- `scripts/zonen/out/.drivetimes-cache.json` (nur Dev)

Die `.gitignore` ist um diese Pfade ergänzt.

## Prod ↔ Dev

Gleich sind u. a. `lib/mailer.js`, `lib/etermin.js`, `lib/booking-core.js`,
`lib/booking-cancel.js`, `routes/api-portal.js` (inkl. `/appointments/:id/move`)
und `server.js` – die Änderungen der letzten Tage (keine eTermin-Mails,
Storno-Mail, Verschieben) liegen in beiden Ordnern gleich.

### Nur in Dev – KI-Analyse der Problembeschreibung („Feature 6“, Stand 11.08.)

| Datei | Einordnung |
|---|---|
| `lib/ai-suggest.js`, `lib/checklist-services.js` | KI-Zuordnung Problembeschreibung → Checklisten-Leistungen (Anthropic SDK) |
| `package.json` / `package-lock.json` | zusätzlich `@anthropic-ai/sdk` |
| `public/js/flow.js` | Problembeschreibung **vor** der Terminwahl, `beforeLeave`-Hook startet die Analyse |
| `public/js/state.js` | `aiExtraMinutes`, `aiAnalysis` im State |
| `src/views/partials/screens/10-problem-description.ejs` | KI-Debug-Panel, nur bei `appEnv === 'dev'` |
| `ai-suggest.js`, `api-booking.js`, `booking-core.js` (Wurzel) | lose Kopien, von nichts eingebunden; nur die Wurzel-`api-booking.js` lädt `lib/ai-suggest` |

Das Feature ist in Dev nur halb verdrahtet: `routes/api-booking.js` lädt
`ai-suggest` nicht. Vor einer Übernahme klären.

### Nur in Dev – Altlasten / Einsatzgebiete

- `lib/api-geo.js` – ältere Kopie von `routes/api-geo.js`, nicht eingebunden
- `lib/api-booking.js` unterscheidet sich von Prod; **beide sind tote Kopien**
  (nirgends per `require` geladen, die echte Route ist `routes/api-booking.js`)
- `scripts/fetch-plz-overlay.js`, `scripts/import-service-area-geojson.js`,
  `scripts/populate-service-areas.js`, `scripts/zonen/` (Prototyp PLZ-Zonen/Fahrzeiten,
  5,6 MB Ausgabedaten)

### Nur in Prod

- `public/admin.html` – Knopf „Abgedeckte PLZ als CSV“ (Point-in-Polygon gegen `plz-region.geojson`)
- `scripts/analytics/` – Auswertungsseite + Sharepics (Skripte übernommen, Daten/Ausgabe nicht)
- `scripts/nextcloud-backfill.js`

## Aufräum-Kandidaten (nicht in diesem PR)

- `lib/api-booking.js` (tot, 521 Zeilen) entfernen
- Die `_backup-*`-Ordner auf dem Server, sobald aus Git deployt wird
- `routes/api-booking.js:422` schickt im Webhook-Payload noch `sendemail: '1'` –
  das geht an den Webhook, nicht an eTermin; prüfen, ob der Empfänger es an eTermin durchreicht.
