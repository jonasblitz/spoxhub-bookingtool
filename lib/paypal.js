/**
 * PayPal helper — server-side wrappers around PayPal Orders v2.
 * Used by:
 *   - routes/api-paypal.js  (create-order / capture-order called from browser)
 *   - routes/api-booking.js (auto-refund when eTermin booking fails)
 *   - scripts/refund-capture.js (manual refund tooling)
 *   - scripts/reconcile-payments.js (täglicher Orphan-Capture-Abgleich)
 *
 * HÄRTUNG (Nov 2026, Orphan-Capture-Vorfall Battermann):
 *   - Alle Calls laufen über ppFetch() mit AbortController-TIMEOUT. Ohne das
 *     hing captureOrder bei stockendem Netz unbegrenzt an `await res.json()`
 *     → Geld eingezogen, aber nie verbucht/erstattet/geloggt.
 *   - captureOrder/refundCapture senden eine `PayPal-Request-Id` (Idempotenz):
 *     ein Retry derselben Order kassiert NICHT doppelt, sondern liefert dasselbe
 *     Ergebnis (bzw. vermeidet den 422 "ORDER_ALREADY_CAPTURED").
 *   - getOrder()/extractCapture() erlauben dem capture-order-Handler, nach einem
 *     Timeout/Fehler den WAHREN Status bei PayPal nachzulesen, statt blind einen
 *     500 zu werfen und eine bereits kassierte Zahlung verwaisen zu lassen.
 */

const PAYPAL_API = process.env.PAYPAL_MODE === 'live'
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

const CURRENCY = 'EUR';

// Default-Timeout für PayPal-HTTP-Calls. Capture bekommt etwas mehr Luft.
const DEFAULT_TIMEOUT_MS = 20000;
const CAPTURE_TIMEOUT_MS = 25000;

let cachedToken = null;
let cachedTokenExpiry = 0;

/**
 * fetch() mit hartem Timeout über AbortController. Wirft bei Timeout einen
 * Fehler mit `code = 'PAYPAL_TIMEOUT'`, damit Aufrufer den Capture-Status
 * gezielt nachprüfen können (statt die Zahlung verwaisen zu lassen).
 */
async function ppFetch(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ac.signal });
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
      const e = new Error(`PayPal request timed out after ${timeoutMs}ms: ${String(url).replace(PAYPAL_API, '')}`);
      e.code = 'PAYPAL_TIMEOUT';
      throw e;
    }
    // Netzwerkfehler (ECONNRESET, socket hang up, DNS…) ebenfalls markieren —
    // auch hier ist der wahre Capture-Status unbekannt und muss nachgeprüft werden.
    const e = new Error(`PayPal network error: ${err.message}`);
    e.code = 'PAYPAL_NETWORK';
    e.cause = err;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function getAccessToken() {
  // Reuse token while it's still valid (PayPal tokens last ~9h, we reuse ~80% of that).
  if (cachedToken && Date.now() < cachedTokenExpiry) return cachedToken;

  const clientId = process.env.PAYPAL_CLIENT_ID;
  const secret   = process.env.PAYPAL_SECRET;
  if (!clientId || !secret) throw new Error('PayPal credentials not configured');

  const auth = Buffer.from(`${clientId}:${secret}`).toString('base64');
  const res = await ppFetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });

  const data = await res.json();
  if (!res.ok) throw new Error(`PayPal auth error: ${data.error_description || res.status}`);

  cachedToken = data.access_token;
  // expires_in is seconds; refresh ~5 min before expiry.
  cachedTokenExpiry = Date.now() + Math.max(0, (data.expires_in - 300)) * 1000;
  return cachedToken;
}

async function createOrder({ amount = '20.00', description = 'Anzahlung Fahrrad-Service', payer = null } = {}) {
  const token = await getAccessToken();
  const orderBody = {
      intent: 'CAPTURE',
      purchase_units: [{ amount: { currency_code: CURRENCY, value: amount }, description }],
      // Reine digitale Anzahlung — kein Versand. NO_SHIPPING entfernt die
      // Versand-/„An Rechnungsadresse liefern"-Abfrage komplett (der Kunde hat
      // seine Adresse im Wizard schon eingegeben) und räumt damit auch den
      // kontrastarmen Adress-Block im Kartenformular weg.
      application_context: {
        shipping_preference: 'NO_SHIPPING',
        user_action: 'PAY_NOW',
        brand_name: 'Radblitz'
      }
    };
  // Payer-Prefill für das Gast-Kartenformular (Vorname/Nachname/PLZ/E-Mail/Handy)
  if (payer && Object.keys(payer).length) orderBody.payer = payer;
  const res = await ppFetch(`${PAYPAL_API}/v2/checkout/orders`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(orderBody)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `PayPal create order failed (${res.status})`);
  return data;
}

/**
 * Capture a PayPal order.
 * @param {string} orderId
 * @param {object} [opts]
 * @param {string} [opts.requestId]  — PayPal-Request-Id (Idempotenz). Default
 *        `capture-<orderId>`, stabil pro Order → Retry kassiert nicht doppelt.
 * Wirft bei Fehler einen Error mit `.status`, `.paypalName`, `.details` und
 * (bei Netz/Timeout) `.code` = 'PAYPAL_TIMEOUT' | 'PAYPAL_NETWORK'.
 */
async function captureOrder(orderId, opts = {}) {
  if (!orderId) throw new Error('orderId required');
  const token = await getAccessToken();
  const res = await ppFetch(`${PAYPAL_API}/v2/checkout/orders/${orderId}/capture`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': opts.requestId || `capture-${orderId}`
    }
  }, CAPTURE_TIMEOUT_MS);
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.message || `PayPal capture failed (${res.status})`);
    err.status = res.status;
    err.paypalName = data.name || null;
    err.details = data.details || null;
    throw err;
  }
  return data;
}

/**
 * Read an order's current state from PayPal (used to recover the TRUE capture
 * status after a timeout/error on capture — so we never leave money orphaned).
 */
async function getOrder(orderId) {
  if (!orderId) throw new Error('orderId required');
  const token = await getAccessToken();
  const res = await ppFetch(`${PAYPAL_API}/v2/checkout/orders/${orderId}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
  }, DEFAULT_TIMEOUT_MS);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `PayPal get order failed (${res.status})`);
  return data;
}

/**
 * Extract the (first) capture from an order object returned by capture/getOrder.
 * @returns {{id:string,status:string,amount:string}|null}
 */
function extractCapture(orderObj) {
  const cap = orderObj && orderObj.purchase_units
    && orderObj.purchase_units[0]
    && orderObj.purchase_units[0].payments
    && orderObj.purchase_units[0].payments.captures
    && orderObj.purchase_units[0].payments.captures[0];
  if (!cap) return null;
  return { id: cap.id, status: cap.status, amount: cap.amount && cap.amount.value };
}

/**
 * Refund a captured payment (full or partial).
 * @param {string} captureId  — PayPal capture ID (e.g. "5XA39972K4440325K")
 * @param {object} [opts]
 * @param {string} [opts.amount]      — partial amount as decimal string ("10.00"); omit for full refund
 * @param {string} [opts.reason]      — short note shown in PayPal back-office (max 30 chars)
 * @param {string} [opts.invoiceId]   — optional invoice reference
 * @param {string} [opts.requestId]   — PayPal-Request-Id (Idempotenz). Default
 *        `refund-<captureId>` → Retry erstattet nicht doppelt.
 * @returns {Promise<object>}         — PayPal refund response
 */
async function refundCapture(captureId, opts = {}) {
  if (!captureId) throw new Error('captureId required');
  const token = await getAccessToken();

  const body = {};
  if (opts.amount) body.amount = { currency_code: CURRENCY, value: opts.amount };
  if (opts.reason) body.note_to_payer = String(opts.reason).slice(0, 250);
  if (opts.invoiceId) body.invoice_id = opts.invoiceId;

  const res = await ppFetch(`${PAYPAL_API}/v2/payments/captures/${captureId}/refund`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': opts.requestId || `refund-${captureId}`
    },
    body: Object.keys(body).length ? JSON.stringify(body) : undefined
  });

  const data = await res.json();
  if (!res.ok) {
    const msg = data.message || data.details?.[0]?.description || `HTTP ${res.status}`;
    throw new Error(`PayPal refund failed: ${msg}`);
  }
  return data;
}

module.exports = {
  PAYPAL_API,
  CURRENCY,
  getAccessToken,
  createOrder,
  captureOrder,
  getOrder,
  extractCapture,
  refundCapture
};
