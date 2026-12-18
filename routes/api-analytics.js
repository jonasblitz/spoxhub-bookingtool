const express = require('express');
const router = express.Router();
const analytics = require('../lib/analytics');

// Fail-soft wrapper — analytics errors shouldn't block UX
async function safely(fn, res, label) {
  try {
    const result = await fn();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error(`[analytics] ${label} error:`, err.message);
    res.json({ ok: false, error: err.message });
  }
}

// POST /screen  { sessionId, screenId, userAgent, referrer, source? }
// Upserts the session row and appends to screen history. Source-Felder
// werden mitgeschrieben wenn der Client sie liefert (von source.js).
router.post('/screen', async (req, res) => {
  const { sessionId, screenId, userAgent, referrer, source } = req.body || {};
  if (!sessionId || !screenId) return res.status(400).json({ ok: false, error: 'sessionId and screenId required' });
  if (!analytics.isConfigured()) return res.json({ ok: false, skipped: true });

  return safely(async () => {
    const meta = {};
    if (userAgent) meta.UserAgent = userAgent.substring(0, 500);
    if (referrer) meta.Referrer = referrer;
    if (source && source.classification) {
      meta.Source = source.classification;
      if (source.utmSource)   meta.UtmSource   = String(source.utmSource).slice(0, 255);
      if (source.utmMedium)   meta.UtmMedium   = String(source.utmMedium).slice(0, 255);
      if (source.utmCampaign) meta.UtmCampaign = String(source.utmCampaign).slice(0, 255);
      if (source.utmContent)  meta.UtmContent  = String(source.utmContent).slice(0, 255);
      if (source.utmTerm)     meta.UtmTerm     = String(source.utmTerm).slice(0, 255);
      const clickId = source.gclid || source.fbclid;
      if (clickId)            meta.ClickId     = String(clickId).slice(0, 255);
    }
    const record = await analytics.appendScreenToSession(sessionId, screenId, meta);
    return { recordId: record?.id };
  }, res, 'screen');
});

// POST /abort  { sessionId, reason, address?, step?, detail? }
// Markiert die Session als abgebrochen mit Grund und (für outside_area) der
// eingegebenen Adresse. Aufrufer: geo.js bei "außerhalb Einsatzgebiet" und
// payment.js bei PayPal-Abbruch/-Fehler/fehlendem Rücksprung (#22).
// `reason` muss eine Option des Airtable-Felds AbortReason sein (sonst lehnt
// Airtable ab); die feinere Stufe steht in `step` und landet in der
// ScreenHistory. Idempotent — gleicher Reason überschreibt nicht.
const PAYMENT_STEP = /^paypal_[a-z_]{1,40}$/;

function paymentAbortLogLine(sessionId, reason, step, detail) {
  const d = (detail && typeof detail === 'object') ? detail : {};
  const part = (k, v, max) => (v ? ` ${k}=${JSON.stringify(String(v).slice(0, max))}` : '');
  return `[payment-abort] ${step} reason=${reason} session=${String(sessionId).slice(0, 64)}`
    + part('order', d.orderId, 40)
    + part('msg', d.message, 300)
    + part('ua', d.userAgent, 300);
}

router.post('/abort', async (req, res) => {
  const { sessionId, reason, address, step, detail } = req.body || {};
  if (!sessionId || !reason) return res.status(400).json({ ok: false, error: 'sessionId and reason required' });
  const paymentStep = typeof step === 'string' && PAYMENT_STEP.test(step) ? step : null;

  // Zahlungsabbrüche immer ins Server-Log — unabhängig von Airtable, damit ein
  // hängengebliebener PayPal-Schritt im pm2-Log nachvollziehbar ist (#22).
  if (paymentStep) console.warn(paymentAbortLogLine(sessionId, reason, paymentStep, detail));

  if (!analytics.isConfigured()) return res.json({ ok: false, skipped: true });

  return safely(async () => {
    const meta = { AbortReason: reason };
    if (address) meta.AbortedAddress = String(address).slice(0, 500);
    // Wir piggybacken auf appendScreenToSession — die Funktion macht ein
    // upsert via SessionID. screenId wird beim Abort als '_abort' getaggt
    // (taucht in ScreenHistory auf, damit die Sequenz klar bleibt).
    const screenId = paymentStep ? `_abort:${reason}:${paymentStep}` : `_abort:${reason}`;
    const record = await analytics.appendScreenToSession(sessionId, screenId, meta);
    return { recordId: record?.id };
  }, res, 'abort');
});

module.exports = router;
module.exports.paymentAbortLogLine = paymentAbortLogLine;
