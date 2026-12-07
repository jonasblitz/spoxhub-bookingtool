/**
 * Booking-Storno-Kernlogik.
 *
 * Ein Airtable-Booking wird storniert:
 *   1. eTermin-Termin löschen (404 wird ignoriert — evtl. bereits manuell weg).
 *   2. Optional PayPal-Refund (nur wenn refund=true UND PayPalCaptureID vorhanden).
 *   3. Airtable Status/CancellationReason/CancellationLog schreiben.
 *
 * Wird sowohl vom Werkstatt-Portal (api-portal.js, actor='portal') als auch vom
 * Kundenportal (api-account.js, actor='customer') aufgerufen.
 */

const paypal = require('./paypal');
const etermin = require('./etermin');

const BASE_URL = 'https://api.airtable.com/v0';

async function airtable(method, table, pathOrQuery = '', body = null, { typecast = false } = {}) {
  const token = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId) throw new Error('Airtable not configured');
  const url = `${BASE_URL}/${baseId}/${table}${pathOrQuery}`;
  const payload = body ? (typecast ? { ...body, typecast: true } : body) : null;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data?.error?.message || data?.error?.type || `HTTP ${res.status}`;
    const err = new Error(`Airtable ${method} ${url} → ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Storniert eine Airtable-Buchung.
 *
 * @param {object} opts
 * @param {string} opts.recordId — Airtable-Record-ID
 * @param {string} opts.reason   — Grund (required, wird in CancellationReason gespeichert)
 * @param {boolean} opts.refund  — PayPal-Refund auslösen? Default false.
 * @param {string} opts.actor    — 'portal' oder 'customer' (Log-Prefix)
 * @returns {Promise<{ok, result, currentFields?}>}
 */
async function performCancel({ recordId, reason, refund = false, actor = 'portal' }) {
  if (!recordId) throw new Error('recordId required');
  if (!reason) throw new Error('reason required');

  const bookings = process.env.AIRTABLE_BOOKINGS_TABLE;
  if (!bookings) throw new Error('AIRTABLE_BOOKINGS_TABLE not set');

  const result = {
    eterminDeleted: false,
    eterminSkipped: false,
    refund: { attempted: false, ok: false, refundId: null, error: null },
    airtableStatus: null
  };

  const current = await airtable('GET', bookings, `/${encodeURIComponent(recordId)}`);
  const f = current.fields || {};

  // 1) eTermin delete (404 ignorieren — Termin evtl. manuell schon weg)
  if (f.EterminBookingID) {
    try {
      await etermin.deleteAppointment(f.EterminBookingID);
      result.eterminDeleted = true;
    } catch (err) {
      const is404 = /\(404\)/.test(String(err.message || ''));
      if (!is404) throw err;
      result.eterminSkipped = true;
    }
  } else {
    result.eterminSkipped = true;
  }

  // 2) PayPal-Refund (nur wenn explizit gewünscht UND CaptureID vorhanden)
  if (refund && f.PayPalCaptureID) {
    result.refund.attempted = true;
    try {
      const r = await paypal.refundCapture(f.PayPalCaptureID, {
        reason: reason.slice(0, 30)
      });
      result.refund.ok = true;
      result.refund.refundId = r?.id || null;
    } catch (err) {
      result.refund.error = err.message;
    }
  }

  // 3) Airtable: Status, Reason, Log
  const newStatus = result.refund.ok ? 'refunded' : 'cancelled';
  const logLine = [
    `[${new Date().toISOString()}] ${actor}: storno`,
    result.eterminDeleted ? 'eTermin=deleted' : (result.eterminSkipped ? 'eTermin=skipped' : ''),
    result.refund.attempted
      ? (result.refund.ok ? `refund=ok(${result.refund.refundId})` : `refund=failed(${result.refund.error})`)
      : 'refund=not_requested',
    `reason="${reason.replace(/"/g, '\\"')}"`
  ].filter(Boolean).join(' · ');

  const previousLog = f.CancellationLog ? `${f.CancellationLog}\n` : '';
  await airtable('PATCH', bookings, `/${encodeURIComponent(recordId)}`, {
    fields: {
      Status: newStatus,
      CancellationReason: reason,
      CancellationLog: `${previousLog}${logLine}`
    }
  }, { typecast: true });
  result.airtableStatus = newStatus;

  return { ok: true, result, currentFields: f };
}

module.exports = { performCancel };
