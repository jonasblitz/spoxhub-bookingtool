/**
 * Webhook-Helper: feuert externe Notifications nach erfolgreichen Buchungen.
 *
 * Aktueller Konsument: n8n-Workflow `spoxhub-order-*` — bekommt nach jeder
 * Buchung dieselbe Payload, die auch eTermin gesehen hat (siehe
 * lib/etermin.js → createAppointment) plus die eTermin-bookingId zur
 * Referenz.
 *
 * Design:
 *   - Fire-and-forget. Webhook-Fehler werden geloggt, aber NIE an den
 *     Aufrufer geworfen — eine erfolgreiche Buchung wird nicht durch
 *     einen flackernden Webhook ungültig.
 *   - URL kommt aus ENV (`N8N_ORDER_WEBHOOK_URL`). Wenn nicht gesetzt
 *     → silent no-op. Token bleibt server-side, nie in Logs.
 *   - Timeout 10s, damit ein hängender n8n nicht den Prozess blockiert.
 */

function redactedUrl(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.has('token')) u.searchParams.set('token', '<redacted>');
    return u.toString();
  } catch { return '<invalid-url>'; }
}

/**
 * Generischer fire-and-forget POST an eine Webhook-URL. Wirft NIE.
 * @param {string|undefined} url  Ziel-URL (leer → silent no-op)
 * @param {object} payload        JSON-Body
 * @param {string} [label]        Kurzname fürs Logging
 */
async function postWebhook(url, payload, label = 'webhook', extraHeaders = {}) {
  if (!url) return { skipped: true, reason: `${label} url not set` };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!r.ok) {
      console.warn(`[${label}] ${redactedUrl(url)} → ${r.status} ${r.statusText}`);
      return { ok: false, status: r.status };
    }
    console.log(`[${label}] ${redactedUrl(url)} → ${r.status}`);
    return { ok: true, status: r.status };
  } catch (err) {
    console.warn(`[${label}] ${redactedUrl(url)} error: ${err.message}`);
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timeout);
  }
}

/** Buchungs-Webhook (n8n `spoxhub-order-*`). */
async function postOrderWebhook(payload) {
  return postWebhook(process.env.N8N_ORDER_WEBHOOK_URL, payload, 'webhook');
}

/**
 * Kontakt-Webhook (I1): feuert bei Anlage eines NEUEN Kontakts → n8n schreibt
 * ins Nextcloud-Adressbuch. Eigene URL, damit unabhängig vom Order-Webhook.
 */
async function postContactWebhook(payload) {
  const secret = process.env.N8N_CONTACT_WEBHOOK_SECRET;
  const headers = secret ? { 'X-Webhook-Secret': secret } : {};
  return postWebhook(process.env.N8N_CONTACT_WEBHOOK_URL, payload, 'contact-webhook', headers);
}

/**
 * Newsletter-Webhook (I4): Empfänger-Upsert in den Newsletter-Service über n8n
 * (aktuell CleverReach, austauschbar). Eigene URL/Secret. Fällt fürs Secret auf
 * das Kontakt-Secret zurück, falls kein eigenes gesetzt ist (gleiche n8n-Instanz).
 */
async function postNewsletterWebhook(payload) {
  const secret = process.env.N8N_NEWSLETTER_WEBHOOK_SECRET || process.env.N8N_CONTACT_WEBHOOK_SECRET;
  const headers = secret ? { 'X-Webhook-Secret': secret } : {};
  return postWebhook(process.env.N8N_NEWSLETTER_WEBHOOK_URL, payload, 'newsletter-webhook', headers);
}

module.exports = { postOrderWebhook, postContactWebhook, postNewsletterWebhook, postWebhook };
