/**
 * TEMPORÄR: Debug-Protokoll für Tests auf booking.dev (Jonas 19.12.).
 *
 * Schalter BOOKING_DEBUG=1, wirkt nie mit APP_ENV=prod. Merkt sich die letzten 200
 * Aufrufe im Speicher: Browser → Bookingtool (/api/*) und Bookingtool → SpoxHub, mit
 * Anfrage und Antwort. Anzeige: Debug-Fenster auf der Buchungsseite und /debug.
 * Schlüssel und Tokens werden nie gespeichert. Wieder ausbauen, wenn die Tests durch sind.
 */

const MAX = 200;
const MAX_BODY = 6000;
let entries = [];
let seq = 0;

function isEnabled() {
  return process.env.BOOKING_DEBUG === '1' && (process.env.APP_ENV || 'prod') !== 'prod';
}

function trim(v) {
  if (v === undefined) return undefined;
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
  return s.length > MAX_BODY ? `${s.slice(0, MAX_BODY)} … (${s.length} Zeichen)` : s;
}

const SECRET = /authorization|token|key|secret|password|cookie/i;
function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) out[k] = SECRET.test(k) ? '***' : v;
  return out;
}

/** Eintrag merken: channel 'browser' (Browser → Bookingtool) oder 'spoxhub' (Bookingtool → SpoxHub). */
function record({ channel, method, url, headers, request, status, response, ms, error }) {
  if (!isEnabled()) return;
  const e = {
    id: ++seq,
    at: new Date().toISOString(),
    channel,
    method,
    url,
    headers: headers ? cleanHeaders(headers) : undefined,
    request: trim(request),
    status,
    ms,
    response: trim(response),
    error
  };
  entries.push(e);
  if (entries.length > MAX) entries = entries.slice(-MAX);
  console.log(`[debug] ${channel} ${method} ${url} → ${status ?? error ?? '?'}${ms != null ? ` (${ms} ms)` : ''}`);
}

function since(id = 0) {
  return entries.filter(e => e.id > id);
}

/** Express-Middleware für /api/*: Anfrage und JSON-Antwort des Browsers mitschreiben. */
function middleware(req, res, next) {
  if (!isEnabled() || req.path.startsWith('/debug')) return next();
  const t0 = Date.now();
  const origJson = res.json.bind(res);
  res.json = body => {
    record({
      channel: 'browser',
      method: req.method,
      url: req.originalUrl,
      headers: { 'x-service-address': req.get('x-service-address') ? decodeURIComponent(req.get('x-service-address')) : undefined },
      request: req.method === 'GET' ? undefined : req.body,
      status: res.statusCode,
      response: body,
      ms: Date.now() - t0
    });
    return origJson(body);
  };
  next();
}

module.exports = { isEnabled, record, since, middleware, _reset: () => { entries = []; seq = 0; } };
