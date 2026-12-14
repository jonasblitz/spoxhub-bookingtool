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
| Bestätigungsmail | eTermin oder eigener Mailer | nur eigener Mailer (SpoxHub-Mails kommen mit Spoxhub/spoxhub#1354) |
| Anzahlung, Erstattung bei Fehler | Bookingtool | Bookingtool |

Leistungen werden über die Airtable-ID zugeordnet: SpoxHub liefert sie in
`GET /v1/booking/services`. Eine Leistung ohne passende, online buchbare
SpoxHub-Leistung bricht mit einer Fehlermeldung ab statt falsch zu buchen.

Gutschein-Buchungen (`TEST_VOUCHER_CODES`) und alles mit `APP_ENV=dev` gehen
als Testbuchung (`is_test`) nach SpoxHub.

## Noch nicht abgedeckt

- Rabatt-Gutscheine (z. B. HERBSTBLITZ26) buchen in SpoxHub keine Rabatt-Position.
- Termine erscheinen nicht in eTermin (Spiegelung: Spoxhub/spoxhub#1356).
- Storno-/Umbuchungs-Link für Kunden (Spoxhub/spoxhub#1355).
- Frontdesk- und Portal-Wege (`/api/v1`, `/api/portal`) buchen weiter in eTermin.

## Tests

`npm test` — Zuordnung, Zeitumrechnung, Buchungsdaten und der Ablauf
Verfügbarkeit → Slots → Reservierung → Buchung gegen ein nachgebautes SpoxHub.
