/**
 * Mailer — eigener Mailversand für den Buchungs-Flow (Bestätigung + Erinnerung).
 *
 * Ersetzt den eTermin-Eigenversand: volle Kontrolle über Design/Inhalt/Branding.
 * Nutzt dasselbe IONOS-Postfach wie der Magic-Link (Supabase `app_settings.smtp`).
 *
 * KONFIGURATION (alles per .env überschreibbar; die nicht-geheimen Werte haben
 * sinnvolle Defaults, damit auf dem Server NUR `SMTP_PASS` gesetzt werden muss):
 *   SMTP_HOST      (default smtp.ionos.de)
 *   SMTP_PORT      (default 587)
 *   SMTP_SECURE    (default false → STARTTLS auf 587)
 *   SMTP_USER      (default noreply@spoxhub.io)
 *   SMTP_PASS      (PFLICHT — ohne Passwort ist der Mailer „nicht konfiguriert")
 *   SMTP_FROM      (default "Radblitz <noreply@spoxhub.io>")
 *   MAIL_REPLY_TO  (default jonas@radblitz.de)
 *
 * FAIL-SOFT: `sendBookingConfirmation`/`sendBookingReminder` werfen NIE — sie
 * geben nur einen Status zurück und loggen Fehler. Eine Buchung darf an einer
 * Mail nie scheitern.
 */

const nodemailer = require('nodemailer');

const BRAND = {
  name:       process.env.MAIL_BRAND_NAME || 'Radblitz',
  purple:     '#3d0046',
  purpleDeep: '#2a0033',
  lime:       '#e8ff00',
  lightBg:    '#f4f2f6',
  cardPurple: '#f5e6f7',
  text:       '#241a29',
  muted:      '#6b6472',
  agbUrl:     process.env.AGB_URL     || 'https://radblitz.de/agb/',
  privacyUrl: process.env.PRIVACY_URL || 'https://radblitz.de/datenschutz/',
  website:    'https://radblitz.de'
};

// ─────────────────────────────────────────────────────────────────────────────
// SMTP-Konfiguration
//
// Primärquelle: Supabase (`app_settings.smtp` + Vault-RPC `app_smtp_credentials`)
// — dieselbe Config wie Magic-Link/admin-mail. Der Buchungsserver hat den
// Service-Role-Key bereits, zieht also Host/User/**Passwort** zur Laufzeit selbst.
// KEIN SMTP-Secret in der .env nötig. Fallback: reine .env-Werte (falls Supabase
// nicht erreichbar ist). 10-Minuten-Cache.
// ─────────────────────────────────────────────────────────────────────────────

const CFG_TTL_MS = 10 * 60 * 1000;
let _cfg = null;
let _cfgAt = 0;
let _transport = null;
let _transportKey = '';

/** Reiner .env-Fallback (nur wenn Supabase nicht liefert). */
function envConfig() {
  const host     = process.env.SMTP_HOST || 'smtp.ionos.de';
  const port     = Number(process.env.SMTP_PORT || 587);
  const secure   = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const user     = process.env.SMTP_USER || 'noreply@spoxhub.io';
  const pass     = process.env.SMTP_PASS || '';
  const fromAddr = process.env.SMTP_FROM_ADDRESS || user;
  const fromName = process.env.MAIL_FROM_NAME || BRAND.name;
  const from     = process.env.SMTP_FROM || `${fromName} <${fromAddr}>`;
  const replyTo  = process.env.MAIL_REPLY_TO || 'jonas@radblitz.de';
  return { host, port, secure, user, pass, from, replyTo, source: 'env' };
}

// Buchungs-eigene Supabase-Config (getrennt von SpoxHub-Plattform-Mail); per Env
// überschreibbar. Fallback-Kette unten deckt auch die alte `smtp`-Config ab.
const SUPA_SMTP_KEY = process.env.MAIL_SUPABASE_KEY || 'smtp_booking';
const SUPA_SMTP_RPC = process.env.MAIL_SUPABASE_RPC || 'booking_smtp_credentials';

/** Eine Supabase-SMTP-Config (Key + Credentials-RPC) laden. null bei leer/Fehler. */
async function loadSupabaseSet(admin, key, rpc) {
  const s = await admin.from('app_settings').select('value').eq('key', key).maybeSingle();
  const v = s && s.data && s.data.value;
  if (!v || !v.host || !v.username) return null;
  const cred = await admin.rpc(rpc);
  const pass = cred && cred.data && cred.data.password;
  if (!pass) return null;
  const fromAddr = v.from_address || v.username;
  const fromName = process.env.MAIL_FROM_NAME || v.from_name || BRAND.name;
  return {
    host: v.host,
    port: Number(v.port || 587),
    secure: !!v.secure,
    user: v.username,
    pass,
    from: `${fromName} <${fromAddr}>`,
    replyTo: process.env.MAIL_REPLY_TO || v.reply_to || 'info@radblitz.de',
    source: `supabase:${key}`
  };
}

/**
 * SMTP-Config aus Supabase. Primär die buchungseigene (`smtp_booking`); nur wenn
 * die (noch) kein Passwort hat, Fallback auf die alte Plattform-Config (`smtp`).
 */
async function loadFromSupabase() {
  let supa;
  try { supa = require('./supabase'); } catch { return null; }
  if (!supa.isConfigured || !supa.isConfigured()) return null;
  const admin = supa.getAdminClient();
  const booking = await loadSupabaseSet(admin, SUPA_SMTP_KEY, SUPA_SMTP_RPC).catch(() => null);
  if (booking) return booking;
  return loadSupabaseSet(admin, 'smtp', 'app_smtp_credentials').catch(() => null);
}

/** Aktuelle SMTP-Config (gecacht). Supabase zuerst, sonst .env. */
async function loadConfig() {
  if (_cfg && (Date.now() - _cfgAt) < CFG_TTL_MS) return _cfg;
  // Präzedenz: explizites SMTP_PASS in der .env GEWINNT (einfacher Override-/Fix-
  // Pfad, falls das Vault-Passwort falsch/abgelaufen ist). Sonst Supabase/Vault.
  const env = envConfig();
  let cfg = null;
  if (env.pass) {
    cfg = env;
  } else {
    try { cfg = await loadFromSupabase(); }
    catch (e) { console.warn('[mailer] Supabase-SMTP-Load fehlgeschlagen:', e.message); }
    if (!cfg || !cfg.pass) cfg = cfg || env;
  }
  // Readiness = echter Auth-Check gegen den SMTP-Server (gecacht mit der Config).
  // WICHTIG als Sicherheitsnetz: nur wenn der Login WIRKLICH klappt, schalten wir
  // den eTermin-Eigenversand ab. Falsche/abgelaufene Creds → ready=false →
  // eTermin verschickt weiter → nie „gar keine Bestätigung".
  cfg.ready = false;
  if (cfg.pass) {
    try { await getTransport(cfg).verify(); cfg.ready = true; }
    catch (e) { console.warn('[mailer] SMTP verify fehlgeschlagen:', e.message); }
  }
  _cfg = cfg;
  _cfgAt = Date.now();
  return _cfg;
}

/** async: true nur wenn der SMTP-Login tatsächlich funktioniert (verify()). */
async function canSend() {
  const c = await loadConfig();
  return !!(c && c.ready);
}

function getTransport(cfg) {
  const key = `${cfg.host}:${cfg.port}:${cfg.user}:${cfg.pass ? cfg.pass.length : 0}`;
  if (_transport && _transportKey === key) return _transport;
  _transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    // IONOS ist manchmal langsam beim Greeting — großzügige Timeouts.
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 20000
  });
  _transportKey = key;
  return _transport;
}

/**
 * Low-level Versand mit 1 Retry. Wirft NIE — gibt {ok, error} zurück.
 */
async function send({ to, subject, text, html, replyTo, attachments }) {
  if (!to) return { ok: false, error: 'no recipient' };
  const cfg = await loadConfig();
  if (!cfg || !cfg.pass) return { ok: false, error: 'SMTP not configured (kein Passwort in Supabase/.env)' };
  const message = {
    from: cfg.from,
    to,
    replyTo: replyTo || cfg.replyTo || undefined,
    subject,
    text,
    html,
    attachments: attachments && attachments.length ? attachments : undefined
  };
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const info = await getTransport(cfg).sendMail(message);
      return { ok: true, messageId: info.messageId };
    } catch (e) {
      lastErr = e;
      console.warn(`[mailer] send attempt ${attempt} failed (${to}):`, e.message);
      if (attempt < 2) await new Promise(r => setTimeout(r, 1500));
    }
  }
  return { ok: false, error: lastErr ? lastErr.message : 'unknown' };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helfer: Datum/Zeit (Berlin-Wandzeit, KEINE UTC-Verschiebung)
// ─────────────────────────────────────────────────────────────────────────────

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

/** Zerlegt "YYYY-MM-DD HH:MM" oder "YYYY-MM-DDTHH:MM(:SS)" in Komponenten. */
function parseLocal(dt) {
  const m = String(dt || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return null;
  return { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5] };
}

function fmtLongDate(dt) {
  const p = parseLocal(dt);
  if (!p) return String(dt || '');
  const wd = WEEKDAYS[new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay()];
  return `${wd}, ${String(p.d).padStart(2, '0')}. ${MONTHS[p.mo - 1]} ${p.y}`;
}

function fmtTime(dt) {
  const p = parseLocal(dt);
  if (!p) return '';
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
}

/** "09:30 – 11:25 Uhr" (end optional). */
function fmtTimeRange(start, end) {
  const s = fmtTime(start);
  const e = fmtTime(end);
  return e ? `${s} – ${e} Uhr` : `${s} Uhr`;
}

function fmtEur(n) {
  if (n == null || n === '') return null;
  return (Number(n) || 0).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function greeting(salutation, firstName, lastName) {
  const name = [firstName, lastName].filter(Boolean).join(' ').trim();
  if (name) return `Hallo ${name}`;
  return 'Hallo';
}

// ─────────────────────────────────────────────────────────────────────────────
// ICS (Kalender-Anhang) — durchgängig Europe/Berlin (MEZ/MESZ) via VTIMEZONE
// ─────────────────────────────────────────────────────────────────────────────

// Statischer VTIMEZONE-Block für Europe/Berlin: MEZ (CET, +1) / MESZ (CEST, +2)
// mit korrekten DST-Umschaltregeln. Damit ist die Zeit im Termin eindeutig als
// Ortszeit definiert — Clients zeigen sie konsistent, egal welche Gerätezeitzone.
const VTIMEZONE_BERLIN = [
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Berlin',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE'
];

/** Berlin-Wandzeit "YYYY-MM-DD HH:MM" → "YYYYMMDDTHHMMSS" (ohne Z, lokale Zeit). */
function icsLocalStamp(dt) {
  const p = parseLocal(dt);
  if (!p) return null;
  const z = n => String(n).padStart(2, '0');
  return `${p.y}${z(p.mo)}${z(p.d)}T${z(p.h)}${z(p.mi)}00`;
}

/** UTC-Zeitstempel "YYYYMMDDTHHMMSSZ" (nur für DTSTAMP). */
function icsUtcStamp(utcMs) {
  const d = new Date(utcMs);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function icsEscape(s) {
  return String(s == null ? '' : s)
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

/** Zeilenfaltung nach RFC 5545 (~73 Zeichen, Fortsetzung mit Leerzeichen). */
function icsFold(line) {
  if (line.length <= 73) return line;
  const out = [line.slice(0, 73)];
  let s = line.slice(73);
  while (s.length) { out.push(' ' + s.slice(0, 72)); s = s.slice(72); }
  return out.join('\r\n');
}

/** .ics-String für die Bestätigung (Ort, Zeit, Leistungen) — Zeiten in Europe/Berlin. */
function buildICS(d) {
  const dtStart = icsLocalStamp(d.start);
  // End = angegebenes Ende, sonst Start + 60 Min (in Berlin-Ortszeit).
  let dtEnd = d.end ? icsLocalStamp(d.end) : null;
  if (!dtEnd && dtStart) {
    const p = parseLocal(d.start);
    const plus = new Date(Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi + 60, 0)); // rein rechnerisch
    const z = n => String(n).padStart(2, '0');
    dtEnd = `${plus.getUTCFullYear()}${z(plus.getUTCMonth() + 1)}${z(plus.getUTCDate())}T${z(plus.getUTCHours())}${z(plus.getUTCMinutes())}00`;
  }

  const bike = [d.vehicleLabel, d.bikeBrand, d.bikeModel].filter(Boolean).join(' ');
  const serviceLines = (d.services || []).filter(s => s && s.name).map(s => {
    const qty = s.quantity && s.quantity > 1 ? `${s.quantity}× ` : '';
    return `- ${qty}${s.name}`;
  });
  const descParts = [];
  if (serviceLines.length) descParts.push('Leistungen:\n' + serviceLines.join('\n'));
  if (bike) descParts.push('Fahrrad: ' + bike);
  descParts.push('Fragen? Antworte auf die Bestätigungs-Mail oder info@radblitz.de');

  const uid = `${d.bookingId || 'booking-' + dtStart}@radblitz.de`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Radblitz//Buchung//DE',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...VTIMEZONE_BERLIN,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${icsUtcStamp(Date.now())}`,
    `DTSTART;TZID=Europe/Berlin:${dtStart}`,
    `DTEND;TZID=Europe/Berlin:${dtEnd}`,
    'SUMMARY:' + icsEscape('Fahrrad-Service bei Radblitz'),
    d.locationText ? 'LOCATION:' + icsEscape(d.locationText) : null,
    'DESCRIPTION:' + icsEscape(descParts.join('\n\n')),
    'ORGANIZER;CN=Radblitz:mailto:info@radblitz.de',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].filter(Boolean).map(icsFold);
  return lines.join('\r\n') + '\r\n';
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML-Layout (tabellenbasiert, Inline-Styles → E-Mail-Client-kompatibel)
// ─────────────────────────────────────────────────────────────────────────────

function layout({ title, preheader, contentHtml }) {
  const font = "font-family:'Poppins','Segoe UI',Helvetica,Arial,sans-serif;";
  return `<!DOCTYPE html>
<html lang="de"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.lightBg};${font}color:${BRAND.text};">
<span style="display:none!important;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${escapeHtml(preheader || '')}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.lightBg};">
  <tr><td align="center" style="padding:24px 12px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(61,0,70,.10);">
      <!-- Header -->
      <tr><td style="background:${BRAND.purple};padding:26px 32px 22px;">
        <div style="font-size:24px;font-weight:700;color:#ffffff;letter-spacing:.5px;">${escapeHtml(BRAND.name)}</div>
        <div style="height:4px;width:46px;background:${BRAND.lime};border-radius:2px;margin-top:8px;"></div>
      </td></tr>
      <!-- Body -->
      <tr><td style="padding:30px 32px 8px;font-size:15px;line-height:1.6;color:${BRAND.text};">
        ${contentHtml}
      </td></tr>
      <!-- Footer -->
      <tr><td style="padding:22px 32px 30px;border-top:1px solid #eee;">
        <p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:${BRAND.muted};">
          Diese E-Mail wurde automatisch versendet. Bei Fragen antworte einfach direkt auf diese Nachricht.
        </p>
        <p style="margin:0;font-size:12px;line-height:1.6;color:${BRAND.muted};">
          <a href="${BRAND.website}" style="color:${BRAND.muted};text-decoration:underline;">${escapeHtml(BRAND.name)}</a>
          &nbsp;·&nbsp;
          <a href="${BRAND.agbUrl}" style="color:${BRAND.muted};text-decoration:underline;">AGB</a>
          &nbsp;·&nbsp;
          <a href="${BRAND.privacyUrl}" style="color:${BRAND.muted};text-decoration:underline;">Datenschutz</a>
        </p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

/** Hervorgehobene Termin-Box (Datum/Zeit/Ort). */
function appointmentBox({ dateLabel, timeLabel, locationLabel, locationText }) {
  const rows = [
    ['Datum', dateLabel],
    ['Uhrzeit', timeLabel],
    [locationLabel || 'Ort', locationText]
  ].filter(r => r[1]);
  const html = rows.map(([k, v]) => `
    <tr>
      <td style="padding:3px 14px 3px 0;font-size:13px;color:${BRAND.muted};white-space:nowrap;vertical-align:top;">${escapeHtml(k)}</td>
      <td style="padding:3px 0;font-size:15px;font-weight:600;color:${BRAND.text};">${escapeHtml(v)}</td>
    </tr>`).join('');
  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
    style="background:${BRAND.cardPurple};border-left:4px solid ${BRAND.lime};border-radius:10px;margin:6px 0 20px;">
    <tr><td style="padding:16px 20px;">
      <table role="presentation" cellpadding="0" cellspacing="0">${html}</table>
    </td></tr>
  </table>`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Template: Bestätigung
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {object} d
 * @param {string} d.to
 * @param {string} [d.salutation] Anrede
 * @param {string} [d.firstName]
 * @param {string} [d.lastName]
 * @param {string} d.start  "YYYY-MM-DD HH:MM"
 * @param {string} [d.end]
 * @param {string} [d.locationType]  mobil|anderer_ort|werkstatt
 * @param {string} [d.locationText]  Service-Adresse / Werkstatt
 * @param {Array<{name,price,quantity}>} [d.services]
 * @param {number} [d.total]
 * @param {number} [d.travelFee]
 * @param {number} [d.depositAmount]
 * @param {string} [d.vehicleLabel]  z.B. "E-Bike"
 * @param {string} [d.bikeBrand]
 * @param {string} [d.bikeModel]
 */
function buildConfirmation(d) {
  const isMobile = d.locationType && d.locationType !== 'werkstatt';
  const locationLabel = isMobile ? 'Wir kommen zu' : 'Werkstatt';
  const dateLabel = fmtLongDate(d.start);
  // Werkstatt-Tagestermin (d.dropOff): Abgabezeitraum statt Uhrzeit, fertig 48 Stunden nach
  // der Annahme (Werktage). Der Wunsch des Kunden (d.readyWish) wird versucht, nicht zugesagt.
  const timeLabel = d.dropOff ? `Abgabe ${fmtTimeRange(d.start, d.end)}` : fmtTimeRange(d.start, d.end);
  const returnLabel = d.dropOff && d.returnFrom ? fmtLongDate(`${d.returnFrom} 00:00`) : null;
  const wishLabel = d.dropOff && d.readyWish ? `${fmtLongDate(d.readyWish)}, ${fmtTime(d.readyWish)} Uhr` : null;
  // Ein Wunsch am oder nach dem Rückgabetag ersetzt die 48 Stunden, ein früherer steht daneben.
  const wishIsLater = !!wishLabel && !!d.returnFrom && String(d.readyWish).slice(0, 10) >= d.returnFrom;
  const returnNote = d.dropOff
    ? [
        wishIsLater ? '' : 'Dein Rad ist innerhalb von 48 Stunden nach der Annahme fertig, Wochenenden und Feiertage zählen nicht mit.',
        !wishIsLater && returnLabel ? `Voraussichtlich ist das ab <strong>${escapeHtml(returnLabel)}</strong>.` : '',
        wishLabel ? `Wir versuchen, dein Rad bis <strong>${escapeHtml(wishLabel)}</strong> fertig zu haben.` : '',
        'Wir melden uns, sobald du es abholen kannst.'
      ].filter(Boolean).join(' ')
    : '';

  const bike = [d.vehicleLabel, d.bikeBrand, d.bikeModel].filter(Boolean).join(' ');

  const serviceRows = (d.services || []).filter(s => s && s.name).map(s => {
    const qty = s.quantity && s.quantity > 1 ? `${s.quantity}× ` : '';
    const price = fmtEur(s.price);
    return `<tr>
      <td style="padding:4px 0;font-size:14px;color:${BRAND.text};">• ${escapeHtml(qty + s.name)}</td>
      <td style="padding:4px 0;font-size:14px;color:${BRAND.muted};text-align:right;white-space:nowrap;">${price ? escapeHtml(price) : ''}</td>
    </tr>`;
  }).join('');

  const priceExtra = [];
  const travel = fmtEur(d.travelFee);
  if (d.travelFee > 0 && travel) priceExtra.push(['Anfahrt', travel]);
  const total = fmtEur(d.total);
  const deposit = fmtEur(d.depositAmount);

  const summaryTable = (serviceRows || total) ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:2px 0 18px;">
      ${serviceRows}
      ${priceExtra.map(([k, v]) => `<tr>
        <td style="padding:4px 0;font-size:14px;color:${BRAND.muted};">${escapeHtml(k)}</td>
        <td style="padding:4px 0;font-size:14px;color:${BRAND.muted};text-align:right;">${escapeHtml(v)}</td></tr>`).join('')}
      ${total ? `<tr>
        <td style="padding:8px 0 0;font-size:15px;font-weight:700;color:${BRAND.text};border-top:1px solid #eee;">Geschätzter Gesamtpreis</td>
        <td style="padding:8px 0 0;font-size:15px;font-weight:700;color:${BRAND.text};text-align:right;border-top:1px solid #eee;">${escapeHtml(total)}</td></tr>` : ''}
    </table>` : '';

  const depositNote = deposit
    ? `<p style="margin:0 0 16px;font-size:14px;color:${BRAND.muted};">Deine Anzahlung von <strong>${escapeHtml(deposit)}</strong> ist eingegangen und wird mit dem Rechnungsbetrag verrechnet.</p>`
    : '';

  const contentHtml = `
    <p style="margin:0 0 4px;font-size:18px;font-weight:700;color:${BRAND.purple};">Dein Termin ist bestätigt 🚲</p>
    <p style="margin:0 0 18px;">${escapeHtml(greeting(d.salutation, d.firstName, d.lastName))},</p>
    <p style="margin:0 0 6px;">vielen Dank für deine Buchung! Wir haben deinen Termin fest eingeplant:</p>
    ${appointmentBox({ dateLabel, timeLabel, locationLabel, locationText: d.locationText })}
    ${returnNote ? `<p style="margin:0 0 14px;font-size:14px;">${returnNote}</p>` : ''}
    ${bike ? `<p style="margin:0 0 14px;font-size:14px;"><span style="color:${BRAND.muted};">Fahrrad:</span> <strong>${escapeHtml(bike)}</strong></p>` : ''}
    ${serviceRows ? `<p style="margin:0 0 4px;font-weight:600;">Deine Leistungen</p>${summaryTable}` : summaryTable}
    ${depositNote}
    <p style="margin:0 0 6px;font-size:13px;color:${BRAND.muted};">
      Du musst den Termin verschieben oder absagen? Melde dich einfach bis spätestens 24&nbsp;Stunden vorher per Antwort auf diese E-Mail oder telefonisch bei uns.
    </p>
    <p style="margin:18px 0 0;">Bis bald!<br>Dein ${escapeHtml(BRAND.name)}-Team</p>
  `;

  // Text-Fallback
  const textLines = [
    greeting(d.salutation, d.firstName, d.lastName) + ',',
    '',
    'vielen Dank für deine Buchung! Dein Termin ist bestätigt:',
    '',
    `  Datum:   ${dateLabel}`,
    `  ${d.dropOff ? 'Abgabe:  ' : 'Uhrzeit: '}${d.dropOff ? timeLabel.replace(/^Abgabe /, '') : timeLabel}`,
    d.dropOff && !wishIsLater ? `  Fertig:  innerhalb von 48 Stunden nach der Annahme (Werktage)${returnLabel ? ', voraussichtlich ab ' + returnLabel : ''}` : null,
    wishLabel ? `  Wunsch:  Wir versuchen, dein Rad bis ${wishLabel} fertig zu haben` : null,
    d.locationText ? `  ${locationLabel}: ${d.locationText}` : null,
    bike ? `  Fahrrad: ${bike}` : null,
    ''
  ];
  if (serviceRows) {
    textLines.push('Leistungen:');
    (d.services || []).filter(s => s && s.name).forEach(s => {
      const qty = s.quantity && s.quantity > 1 ? `${s.quantity}× ` : '';
      const price = fmtEur(s.price);
      textLines.push(`  - ${qty}${s.name}${price ? ' (' + price + ')' : ''}`);
    });
    if (total) textLines.push(`  Geschätzter Gesamtpreis: ${total}`);
    textLines.push('');
  }
  if (deposit) textLines.push(`Deine Anzahlung von ${deposit} ist eingegangen und wird mit dem Rechnungsbetrag verrechnet. Den Endbetrag kannst du dann bargeldlos vor Ort bezahlen.`, '');
  textLines.push('Zum Verschieben/Absagen bitte bis 24 Stunden vorher per E-Mail oder Telefon melden.', '', `Bis bald! Dein ${BRAND.name}-Team`);

  return {
    subject: d.dropOff ? `Terminbestätigung: ${dateLabel}` : `Terminbestätigung: ${dateLabel}, ${fmtTime(d.start)} Uhr`,
    text: textLines.filter(l => l !== null).join('\n'),
    html: layout({
      title: 'Terminbestätigung',
      preheader: d.dropOff
        ? `Dein Werkstatt-Termin mit Radblitz am ${dateLabel} ist bestätigt.`
        : `Dein Termin mit Radblitz am ${dateLabel} um ${fmtTime(d.start)} Uhr ist bestätigt.`,
      contentHtml
    }),
    attachments: [{
      filename: 'radblitz-termin.ics',
      content: buildICS(d),
      contentType: 'text/calendar; charset=utf-8; method=PUBLISH'
    }]
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Template: Erinnerung (24 h vorher)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {object} d
 * @param {string} d.to
 * @param {string} [d.salutation]
 * @param {string} [d.firstName]
 * @param {string} [d.lastName]
 * @param {string} d.start
 * @param {string} [d.end]
 * @param {string} [d.locationType]
 * @param {string} [d.locationText]
 * @param {string} [d.servicesText]
 * @param {string} [d.vehicleLabel]
 * @param {string} [d.bikeBrand]
 * @param {string} [d.bikeModel]
 */
function buildReminder(d) {
  const isMobile = d.locationType && d.locationType !== 'werkstatt';
  const locationLabel = isMobile ? 'Wir kommen zu' : 'Werkstatt';
  const dateLabel = fmtLongDate(d.start);
  const timeLabel = fmtTimeRange(d.start, d.end);
  const bike = [d.vehicleLabel, d.bikeBrand, d.bikeModel].filter(Boolean).join(' ');
  const services = (d.servicesText || '').trim();

  const contentHtml = `
    <p style="margin:0 0 4px;font-size:18px;font-weight:700;color:${BRAND.purple};">Erinnerung an deinen Termin.</p>
    <p style="margin:0 0 18px;">${escapeHtml(greeting(d.salutation, d.firstName, d.lastName))},</p>
    <p style="margin:0 0 6px;">kurze Erinnerung: dein Termin mit Radblitz ist schon <strong>morgen</strong>.</p>
    ${appointmentBox({ dateLabel, timeLabel, locationLabel, locationText: d.locationText })}
    ${bike ? `<p style="margin:0 0 8px;font-size:14px;"><span style="color:${BRAND.muted};">Fahrrad:</span> <strong>${escapeHtml(bike)}</strong></p>` : ''}
    ${services ? `<p style="margin:0 0 14px;font-size:14px;"><span style="color:${BRAND.muted};">Leistungen:</span> ${escapeHtml(services)}</p>` : ''}
    <p style="margin:0 0 6px;font-size:13px;color:${BRAND.muted};">
      Bitte sorge dafür, dass dein Fahrrad zugänglich ist${isMobile ? ' und wir gut zu dir gelangen' : ''}. Solltest du es doch nicht schaffen, antworte einfach auf diese E-Mail oder ruf uns an.
    </p>
    <p style="margin:18px 0 0;">Bis morgen!<br>Dein ${escapeHtml(BRAND.name)}-Team</p>
  `;

  const textLines = [
    greeting(d.salutation, d.firstName, d.lastName) + ',',
    '',
    'kurze Erinnerung: dein Termin bei uns ist schon morgen.',
    '',
    `  Datum:   ${dateLabel}`,
    `  Uhrzeit: ${timeLabel}`,
    d.locationText ? `  ${locationLabel}: ${d.locationText}` : null,
    bike ? `  Fahrrad: ${bike}` : null,
    services ? `  Leistungen: ${services}` : null,
    '',
    'Bitte sorge dafür, dass dein Fahrrad zugänglich ist. Falls es doch nicht klappt, melde dich per E-Mail oder Telefon.',
    '',
    `Bis morgen! Dein ${BRAND.name}-Team`
  ];

  return {
    subject: `Erinnerung: dein Termin morgen um ${fmtTime(d.start)} Uhr`,
    text: textLines.filter(l => l !== null).join('\n'),
    html: layout({
      title: 'Terminerinnerung',
      preheader: `Dein Termin ist morgen, ${dateLabel} um ${fmtTime(d.start)} Uhr.`,
      contentHtml
    })
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Öffentliche, fail-soft Versand-Wrapper
// ─────────────────────────────────────────────────────────────────────────────

async function sendBookingConfirmation(d) {
  try {
    if (!d || !d.to) return { ok: false, error: 'no recipient' };
    const { subject, text, html, attachments } = buildConfirmation(d);
    const r = await send({ to: d.to, subject, text, html, attachments });
    console.log(`[mailer] confirmation → ${d.to}: ${r.ok ? 'ok' : 'FAILED ' + r.error}`);
    return r;
  } catch (e) {
    console.warn('[mailer] sendBookingConfirmation error:', e.message);
    return { ok: false, error: e.message };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Template: Absage (Kunde storniert selbst im Kundenkonto)
// ─────────────────────────────────────────────────────────────────────────────

/** Airtable-Zeitpunkt (UTC, ISO) → Berlin-Wandzeit "YYYY-MM-DD HH:MM". */
function berlinLocal(iso) {
  const date = new Date(iso);
  if (isNaN(date.getTime())) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/**
 * @param {object} d
 * @param {string} d.to
 * @param {string} [d.firstName]
 * @param {string} d.slotIso          Airtable SelectedSlot (UTC)
 * @param {string} [d.locationType]   mobil|anderer_ort|werkstatt
 * @param {string} [d.locationText]
 * @param {{attempted:boolean, ok:boolean}} [d.refund]
 * @param {number} [d.depositAmount]
 */
function buildCancellation(d) {
  const start = berlinLocal(d.slotIso);
  const isMobile = d.locationType && d.locationType !== 'werkstatt';
  const locationLabel = isMobile ? 'Wir wären gekommen zu' : 'Werkstatt';
  const dateLabel = start ? fmtLongDate(start) : '';
  const timeLabel = start ? `${fmtTime(start)} Uhr` : '';
  const deposit = Number(d.depositAmount) > 0 ? fmtEur(Number(d.depositAmount)) : null;
  const refundLine = !d.refund || !d.refund.attempted ? null
    : d.refund.ok
      ? `Deine Anzahlung${deposit ? ` von ${deposit}` : ''} erstatten wir über PayPal. Das kann ein paar Tage dauern.`
      : 'Deine Anzahlung erstatten wir dir separat. Wir melden uns dazu bei dir.';

  const contentHtml = `
    <p style="margin:0 0 4px;font-size:18px;font-weight:700;color:${BRAND.purple};">Dein Termin ist abgesagt.</p>
    <p style="margin:0 0 18px;">${escapeHtml(greeting(null, d.firstName, null))},</p>
    <p style="margin:0 0 6px;">du hast diesen Termin storniert:</p>
    ${appointmentBox({ dateLabel, timeLabel, locationLabel, locationText: d.locationText })}
    ${refundLine ? `<p style="margin:0 0 14px;">${escapeHtml(refundLine)}</p>` : ''}
    <p style="margin:0 0 6px;">Du brauchst einen neuen Termin? Buch ihn einfach online oder antworte auf diese E-Mail.</p>
    <p style="margin:18px 0 0;">Bis bald!<br>Dein ${escapeHtml(BRAND.name)}-Team</p>
  `;

  const textLines = [
    greeting(null, d.firstName, null) + ',',
    '',
    'du hast diesen Termin storniert:',
    '',
    dateLabel ? `  Datum:   ${dateLabel}` : null,
    timeLabel ? `  Uhrzeit: ${timeLabel}` : null,
    d.locationText ? `  ${locationLabel}: ${d.locationText}` : null,
    '',
    refundLine,
    refundLine ? '' : null,
    'Du brauchst einen neuen Termin? Buch ihn einfach online oder antworte auf diese E-Mail.',
    '',
    `Bis bald! Dein ${BRAND.name}-Team`
  ];

  return {
    subject: dateLabel ? `Dein Termin am ${dateLabel} ist abgesagt` : 'Dein Termin ist abgesagt',
    text: textLines.filter(l => l !== null).join('\n'),
    html: layout({
      title: 'Termin abgesagt',
      preheader: dateLabel ? `Dein Termin am ${dateLabel} um ${timeLabel} ist abgesagt.` : 'Dein Termin ist abgesagt.',
      contentHtml
    })
  };
}

async function sendBookingCancellation(d) {
  try {
    if (!d || !d.to) return { ok: false, error: 'no recipient' };
    // Dev nutzt das echte Airtable: dort nur an Testadressen schicken.
    if ((process.env.APP_ENV || 'prod') === 'dev' && !/devtest|@radblitz\.de$/i.test(d.to)) {
      console.log(`[mailer] cancellation → ${d.to}: übersprungen (Dev, keine Testadresse)`);
      return { ok: false, error: 'dev: no test recipient' };
    }
    const { subject, text, html } = buildCancellation(d);
    const r = await send({ to: d.to, subject, text, html });
    console.log(`[mailer] cancellation → ${d.to}: ${r.ok ? 'ok' : 'FAILED ' + r.error}`);
    return r;
  } catch (e) {
    console.warn('[mailer] sendBookingCancellation error:', e.message);
    return { ok: false, error: e.message };
  }
}

async function sendBookingReminder(d) {
  try {
    if (!d || !d.to) return { ok: false, error: 'no recipient' };
    const { subject, text, html } = buildReminder(d);
    const r = await send({ to: d.to, subject, text, html });
    console.log(`[mailer] reminder → ${d.to}: ${r.ok ? 'ok' : 'FAILED ' + r.error}`);
    return r;
  } catch (e) {
    console.warn('[mailer] sendBookingReminder error:', e.message);
    return { ok: false, error: e.message };
  }
}

module.exports = {
  canSend,
  loadConfig,
  send,
  buildConfirmation,
  buildReminder,
  sendBookingConfirmation,
  sendBookingReminder,
  buildCancellation,
  sendBookingCancellation,
  // Helfer exportiert für den Reminder-Cron & Tests
  fmtLongDate, fmtTime, fmtTimeRange, parseLocal
};
