# SpoxHub als Buchungs-Backend (Adapter #8)

Schalter für die eTermin-Ablösung. Standard bleibt eTermin; erst mit
`BOOKING_BACKEND=spoxhub` kommen freie Tage, Slots, Reservierung und Buchung aus
der Kunden-API von SpoxHub (`/v1/booking/*`).

## Einschalten

`.env` des Servers:

```
BOOKING_BACKEND=spoxhub
SPOXHUB_API_URL=https://api.dev.spoxhub.io   # Prod: https://api.spoxhub.io
SPOXHUB_API_KEY=<Kanal-Schlüssel mit Scope booking:write>
```

Optional `SPOXHUB_MAILS=1`: SpoxHub schickt die Bestätigungsmail (mit `termin.ics`),
das Bookingtool dann keine. Erst setzen, wenn `admin-mail` mit Spoxhub/spoxhub#1893
im jeweiligen Supabase-Projekt deployt ist. SpoxHub erinnert diese Kunden auch 24 h vorher
(Spoxhub/spoxhub#1922); `scripts/send-reminders.js` fragt dann `GET /v1/booking/reminders` und lässt
diese Termine aus. Ist SpoxHub nicht erreichbar, erinnert das Skript wie bisher alle.

Danach `pm2 restart spoxhub-booking-dev`. Zurück auf eTermin: Zeile entfernen
oder `BOOKING_BACKEND=etermin`, neu starten.

Der Schlüssel steht in SpoxHub in `api_keys` (nur der SHA-256-Hash). Er gehört
nie ins Repo (das Repo ist öffentlich).

## Was sich ändert

| Schritt | eTermin (Standard) | SpoxHub |
|---|---|---|
| Freie Tage, Slots | eTermin je Kalender | `GET /v1/booking/availability`, `/slots` |
| Reservierung | im Speicher des Prozesses | Hold im Buchungskern (gilt für alle Kanäle) |
| Buchung | eTermin-Termin, n8n legt den Auftrag an | `POST /v1/booking/confirm` legt Kunde, Rad, Auftrag und Termin an |
| Auto-Pause, n8n-Order-Webhook | ja | nein (sonst doppelter Auftrag) |
| Airtable-Protokoll, Kontakt-Webhook, Superchat, Newsletter | ja | ja |
| Bestätigungsmail | eTermin oder eigener Mailer | eigener Mailer; mit `SPOXHUB_MAILS=1` aus SpoxHub mit Kalenderdatei (Spoxhub/spoxhub#1354), auch für Tagestermine, sobald SpoxHub den Versand bestätigt (`notified`) |
| Anzahlung, Erstattung bei Fehler | Bookingtool | Bookingtool |

Leistungen werden über die Airtable-ID zugeordnet: SpoxHub liefert sie in
`GET /v1/booking/services`. Eine Leistung ohne passende, online buchbare
SpoxHub-Leistung bricht mit einer Fehlermeldung ab statt falsch zu buchen.

Gutschein-Buchungen (`TEST_VOUCHER_CODES`) und alles mit `APP_ENV=dev` gehen
als Testbuchung (`is_test`) nach SpoxHub.

## Noch nicht abgedeckt

- Rabatt-Gutscheine (z. B. HERBSTBLITZ26) buchen in SpoxHub keine Rabatt-Position.
- Storno-/Umbuchungs-Link für Kunden (Spoxhub/spoxhub#1355).
- Frontdesk- und Portal-Wege (`/api/v1`, `/api/portal`) buchen weiter in eTermin.

## Tests

`npm test` — Zuordnung, Zeitumrechnung, Buchungsdaten und der Ablauf
Verfügbarkeit → Slots → Reservierung → Buchung gegen ein nachgebautes SpoxHub.

## Schattenbetrieb (#7)

`SPOXHUB_SHADOW=1` (mit `SPOXHUB_API_URL` und `SPOXHUB_API_KEY`, `BOOKING_BACKEND` bleibt
`etermin`): Nach jeder Termin-Anzeige fragt der Server SpoxHub nach denselben Tagen und
Uhrzeiten und schreibt die Unterschiede nach `data/spoxhub-shadow.jsonl`. Der Kunde bekommt
unverändert die eTermin-Antwort und wartet nicht auf SpoxHub. Das Protokoll enthält keine
Adresse und keine Kundendaten und hört bei 20 MB auf.

Auswertung: `node scripts/spoxhub-shadow-report.js`. Aus: Variable entfernen, App neu starten.

## Mehrstandort: Stadtwahl, Marken und Preise je Standort (#16, #17)

**Stadtwahl.** Erste Frage im Ablauf ist die Stadt. Die Liste kommt mit `SPOXHUB_MASTERDATA=1` aus SpoxHub (`GET /v1/booking/sites`, Spoxhub/spoxhub#1810), sonst aus `data/sites.json`
(`code` = Standort-Kürzel in SpoxHub, `onlineBooking`, angebotene Terminarten `modes`,
`workshopAddress`). In der Datei steht nur Hamburg; Bremen und Syke kommen aus SpoxHub, sobald sie dort aktiv sind.
Bei nur einem Standort entfällt die Frage. Standorte mit `onlineBooking: false` werden
angezeigt, buchen aber nicht: Hinweis statt Weiter, keine freien Termine, Reservierung und
Buchung lehnt der Server ab. Vorgabe per Link oder Einbettung: `?standort=bremen`, im iframe-Loader
`data-standort="bremen"`, im WordPress-Plugin `[spoxhub_booking standort="bremen"]` – dann entfällt die
Frage. Hat ein Standort nur eine Terminart (Bremen: nur Werkstatt), entfällt auch die Ortsfrage. Ohne Standort (alte Sitzungen, Frontdesk)
gilt der Standard-Standort Hamburg.

Der Standort geht als `site` an SpoxHub: bei `availability`, `slots`, `holds` und
`confirm` (auch im Schattenbetrieb). Gegenstück: Spoxhub/spoxhub#1784, #1785.

**Marken und Preise aus SpoxHub.** `SPOXHUB_MASTERDATA=1` (mit `SPOXHUB_API_URL`,
`SPOXHUB_API_KEY`, unabhängig von `BOOKING_BACKEND`):

| Was | Quelle mit Schalter | Rückfall |
|---|---|---|
| Marken, Sperre, Spezialisierung | `GET /v1/booking/brands?site=` (Spoxhub/spoxhub#1787) | Airtable „Marken“ |
| Preise und Angebot je Leistung | `GET /v1/booking/services?site=` (Spoxhub/spoxhub#1788) | Airtable „Preisliste“ |

Übernommen wird nur eine Antwort, die `site` zurückgibt; solange SpoxHub die Endpunkte
nicht kennt oder nicht erreichbar ist, bleibt alles wie bisher. Leistungen, die SpoxHub für
den Standort nicht liefert, fallen aus dem Katalog. Texte, Kategorien und Reihenfolge
kommen weiter aus Airtable. Cache je Standort 5 Minuten.

## Werkstatt-Tagestermine (Spoxhub/spoxhub#1811)

`WORKSHOP_DAY_BOOKING=1` (mit `SPOXHUB_API_URL`, `SPOXHUB_API_KEY`) schaltet für Werkstatt-Termine
aller Standorte um:

- Nur Inspektion oder Reparatur (kein Aufbau, keine Leistungsauswahl). Reparatur bucht die Leistung
  aus `WORKSHOP_REPAIR_SERVICE_ID` (Airtable-ID der Pauschale „Reparatur“, 5 AW, „ab“-Preis); die
  Problembeschreibung ist freiwillig. Diese Leistung erscheint nicht im normalen Reparatur-Katalog
  und gilt für jedes Rad; in Airtable trägt sie den Radtyp „Epik“, damit sie ohne die Variable nirgends auftaucht.
  Ohne Variable: Rückfall „Fehlersuche Rad“.
- Kalender zeigt Abgabetage aus `GET /v1/booking/drop-off-days` (Tageskapazität je Standort), keine
  Uhrzeit, keine Reservierung. Fertig 48 Stunden nach der Annahme (Werktage, Datum laut SpoxHub aus
  `return_from`, sonst Anzeige +2 Werktage).
- Wunsch-Fertigstellung (freiwillig, Tag und Uhrzeit) geht als `requested_ready_at` an SpoxHub
  (Spoxhub/spoxhub#1928, dort zuerst ausrollen). Wird versucht, nicht zugesagt.
- Keine Anzahlung: statt PayPal „Termin verbindlich buchen“. Gebucht wird über
  `POST /v1/booking/drop-off`, nicht in eTermin, unabhängig von `BOOKING_BACKEND`.
- Mobile Termine (nur Hamburg) bleiben wie bisher: Uhrzeit, Anzahlung und genaue Leistungsauswahl.

Ohne Schalter bleibt der bisherige Werkstatt-Ablauf (Uhrzeit, Anzahlung); Bremen ist dann nicht buchbar.
