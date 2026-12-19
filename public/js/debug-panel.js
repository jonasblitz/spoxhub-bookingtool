/**
 * TEMPORÄR: Debug-Fenster für Tests auf booking.dev (BOOKING_DEBUG=1, nie auf Prod).
 * Zeigt, was der Browser ans Bookingtool schickt und was das Bookingtool mit SpoxHub
 * austauscht, mit Anfrage und Antwort. Daten kommen von GET api/debug/log.
 * Vollbild unter /debug (z. B. neben der eingebetteten Buchung auf radblitz.de).
 */
(function () {
  const full = !!window.BOOKING_DEBUG_FULL;
  const base = (typeof API_BASE !== 'undefined' && API_BASE) || '';
  let last = 0;
  let open = full;
  const rows = [];

  const css = `
    #dbg{position:fixed;z-index:99999;font:12px/1.4 ui-monospace,Menlo,monospace;color:#111;background:#fff;
      border:2px solid #5A0064;box-shadow:0 4px 20px rgba(0,0,0,.25)}
    #dbg.min{right:12px;bottom:12px;width:auto}
    #dbg.max{right:12px;bottom:12px;width:min(760px,96vw);height:min(70vh,640px);display:flex;flex-direction:column}
    #dbg.full{inset:0;border:0;display:flex;flex-direction:column}
    #dbg header{background:#5A0064;color:#E8FF00;padding:6px 10px;display:flex;gap:10px;align-items:center;cursor:pointer;font-weight:700}
    #dbg header button{background:#E8FF00;color:#5A0064;border:0;border-radius:10px;padding:2px 8px;font:inherit;cursor:pointer}
    #dbg .list{overflow:auto;flex:1}
    #dbg details{border-bottom:1px solid #eee;padding:4px 8px}
    #dbg summary{cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #dbg .ch{display:inline-block;min-width:118px;font-weight:700}
    #dbg .browser{color:#0a58ca}#dbg .spoxhub{color:#9606B8}
    #dbg .bad{color:#c00;font-weight:700}#dbg .good{color:#080}
    #dbg pre{white-space:pre-wrap;word-break:break-all;background:#f6f6f6;margin:4px 0;padding:6px;max-height:320px;overflow:auto}
    #dbg h4{margin:6px 0 0;font-size:11px;color:#555}`;

  const el = document.createElement('div');
  el.id = 'dbg';
  el.innerHTML = `<style>${css}</style><header><span>Debug</span><span class="count">0</span>
    <span style="flex:1"></span><button type="button" data-a="clear">Leeren</button>
    ${full ? '' : '<button type="button" data-a="full">Eigenes Fenster</button>'}</header><div class="list"></div>`;
  const list = el.querySelector('.list');

  function layout() {
    el.className = full ? 'full' : (open ? 'max' : 'min');
    list.style.display = open ? '' : 'none';
  }

  function pretty(s) {
    if (s === undefined || s === null || s === '') return '–';
    try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return String(s); }
  }
  const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  function render(e) {
    const d = document.createElement('details');
    const ok = e.status && e.status < 400;
    const label = e.channel === 'spoxhub' ? 'Bookingtool → SpoxHub' : 'Browser → Bookingtool';
    const head = e.headers && Object.values(e.headers).some(v => v) ? `<h4>Header</h4><pre>${esc(pretty(JSON.stringify(e.headers)))}</pre>` : '';
    d.innerHTML = `<summary><span class="ch ${e.channel}">${label}</span> ${e.at.slice(11, 19)}
      <b>${esc(e.method)}</b> ${esc(e.url)} → <span class="${ok ? 'good' : 'bad'}">${esc(e.status ?? e.error ?? '?')}</span>
      ${e.ms != null ? `${e.ms} ms` : ''}</summary>${head}
      <h4>Gesendet</h4><pre>${esc(pretty(e.request))}</pre>
      <h4>Empfangen</h4><pre>${esc(e.error ? e.error : pretty(e.response))}</pre>`;
    list.prepend(d);
  }

  async function poll() {
    try {
      const r = await fetch(`${base}/api/debug/log?since=${last}`, { cache: 'no-store' });
      if (r.ok) {
        const { entries } = await r.json();
        for (const e of entries) { rows.push(e); render(e); last = Math.max(last, e.id); }
        el.querySelector('.count').textContent = `${rows.length} Aufrufe`;
      }
    } catch (_) { /* nächster Versuch */ }
    setTimeout(poll, 1500);
  }

  el.querySelector('header').addEventListener('click', ev => {
    const a = ev.target.dataset && ev.target.dataset.a;
    if (a === 'clear') { list.innerHTML = ''; rows.length = 0; el.querySelector('.count').textContent = '0 Aufrufe'; return; }
    if (a === 'full') { window.open(`${base}/debug`, 'bookingtool-debug'); return; }
    if (!full) { open = !open; layout(); }
  });

  const mount = () => { document.body.appendChild(el); layout(); poll(); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
