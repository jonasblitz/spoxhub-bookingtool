/**
 * Auth-Helper fürs Booking-Tool.
 *
 *  - Token-Persistenz in localStorage (Schlüssel `booking_jwt`)
 *  - `apiFetch(url, opts)` — Wrapper mit Authorization-Header
 *  - Login-Modal (Magic-Link-Flow): Email eingeben → Lookup → wenn
 *    Bestandskunde, „Hallo VORNAME, Link unterwegs" → Mail-Versand →
 *    User klickt Link in Mail → Browser landet auf /api/auth/callback →
 *    Token landet in localStorage → Wizard wird neu geladen.
 *  - `applyProfileToState()` — nach Login das Profil holen und
 *    BookingState.customer/bike vorbefüllen.
 *
 * Globale `Auth`-Schnittstelle:
 *   Auth.getToken() / setToken(t,r) / clearToken()
 *   Auth.apiFetch(url, opts)
 *   Auth.openLoginModal()
 *   Auth.logout()
 *   Auth.applyProfileToState()  → Promise<{ logged: bool, name: string|null }>
 *   Auth.renderBanner('#auth-banner')
 */

(function () {
  const TOKEN_KEY   = 'booking_jwt';
  const REFRESH_KEY = 'booking_refresh';

  // ─── OAuth Provider Toggle ────────────────────────────────────────────────
  // Aktivierte OAuth-Provider, in der Reihenfolge, in der sie im Login-
  // Modal angezeigt werden. Wieder einschalten: Provider an die Liste anhängen
  // ('google' / 'apple'). Voraussetzung: Provider ist auch im Supabase
  // Dashboard konfiguriert (Authentication → Sign In / Up).
  // Google vorerst deaktiviert — noch nicht ausreichend getestet (2026-07).
  const OAUTH_PROVIDERS = [];

  const PROVIDER_META = {
    google: {
      label: 'Mit Google fortfahren',
      svg: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84c-.21 1.13-.84 2.08-1.79 2.72v2.26h2.9c1.7-1.57 2.69-3.88 2.69-6.62z"/>
        <path fill="#34A853" d="M9 18c2.43 0 4.47-.81 5.96-2.18l-2.9-2.26c-.81.54-1.83.86-3.06.86-2.35 0-4.34-1.59-5.05-3.71H.96v2.34A9 9 0 0 0 9 18z"/>
        <path fill="#FBBC05" d="M3.95 10.71A5.4 5.4 0 0 1 3.66 9c0-.59.1-1.17.29-1.71V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l2.99-2.34z"/>
        <path fill="#EA4335" d="M9 3.58c1.32 0 2.51.46 3.44 1.35l2.58-2.58A8.99 8.99 0 0 0 9 0 9 9 0 0 0 .96 4.95l2.99 2.34C4.66 5.17 6.65 3.58 9 3.58z"/>
      </svg>`
    },
    apple: {
      label: 'Mit Apple fortfahren',
      svg: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="currentColor">
        <path d="M14.84 14.04c-.3.7-.66 1.34-1.08 1.94-.58.81-1.05 1.37-1.42 1.68-.56.51-1.17.78-1.81.8-.46 0-1.02-.13-1.66-.4-.65-.27-1.24-.4-1.78-.4-.57 0-1.18.13-1.83.4-.65.27-1.18.41-1.58.42-.62.02-1.24-.25-1.85-.82-.4-.34-.89-.92-1.48-1.74-.62-.88-1.14-1.9-1.54-3.06C.36 11.6.14 10.5.14 9.45c0-1.22.27-2.27.8-3.15a4.62 4.62 0 0 1 1.66-1.67 4.4 4.4 0 0 1 2.24-.63c.49 0 1.14.15 1.94.45.8.3 1.32.45 1.55.45.17 0 .74-.18 1.71-.53.92-.32 1.69-.46 2.32-.4 1.7.13 2.98.8 3.83 2.02-1.52.91-2.27 2.18-2.26 3.82.01 1.28.48 2.35 1.4 3.2.42.39.89.7 1.41.92-.11.32-.23.63-.36.92zM12.13 1.18c0 .91-.34 1.76-1.01 2.55-.8.94-1.78 1.48-2.83 1.4a2.8 2.8 0 0 1-.03-.34c0-.87.39-1.81 1.07-2.57.34-.39.78-.71 1.31-.97a3.7 3.7 0 0 1 1.45-.41c.01.12.04.23.04.34z"/>
      </svg>`
    }
  };

  // ─── Supabase Browser-Client (für OAuth) ─────────────────────────────────
  // Wird nur initialisiert, wenn die supabase-js-Library + Public-Werte da
  // sind. Bei fehlendem Setup bleiben OAuth-Buttons funktionslos — Magic
  // Link funktioniert weiter über die Booking-Tool-Backend-Endpoints.
  let _sb = null;
  function getSbClient() {
    if (_sb) return _sb;
    if (typeof window.supabase?.createClient !== 'function') return null;
    if (!window.SUPABASE_URL || !window.SUPABASE_ANON_KEY) return null;
    _sb = window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    return _sb;
  }

  // ─── Token-Storage ────────────────────────────────────────────────────────
  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
  }
  function setToken(access, refresh) {
    try {
      if (access)  localStorage.setItem(TOKEN_KEY, access);
      if (refresh) localStorage.setItem(REFRESH_KEY, refresh);
    } catch {}
  }
  function clearToken() {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(REFRESH_KEY);
    } catch {}
  }

  // ─── apiFetch ─────────────────────────────────────────────────────────────
  async function apiFetch(url, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    const tok = getToken();
    if (tok) headers['Authorization'] = `Bearer ${tok}`;
    if (opts.body && !headers['Content-Type'] && typeof opts.body === 'string') {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, Object.assign({}, opts, { headers }));
    if (res.status === 401 && tok) {
      // Token invalid/expired → wegschmeißen, Banner-Refresh
      clearToken();
      window.dispatchEvent(new CustomEvent('auth:changed'));
    }
    return res;
  }

  // ─── Profil laden + auf BookingState anwenden ─────────────────────────────
  async function applyProfileToState() {
    const tok = getToken();
    if (!tok || typeof BookingState === 'undefined') return { logged: false, name: null };

    let data;
    try {
      const r = await apiFetch('api/account/profile');
      if (!r.ok) return { logged: false, name: null };
      data = await r.json();
    } catch (err) {
      console.warn('[auth] profile fetch error:', err.message);
      return { logged: false, name: null };
    }

    // Customer-Stammdaten vorbefüllen — leere Felder im State überschreiben,
    // bereits gesetzte (vom User editierte) Felder respektieren
    const cust = BookingState.get('customer') || {};
    const next = Object.assign({}, cust, {
      vorname: cust.vorname || data.customer?.firstName || '',
      name:    cust.name    || data.customer?.lastName  || '',
      email:   cust.email   || data.contact?.email      || '',
      mobil:   cust.mobil   || data.contact?.phone      || '',
      strasse: cust.strasse || data.address?.street     || '',
      plz:     cust.plz     || data.address?.plz        || '',
      ort:     cust.ort     || data.address?.city       || ''
    });
    if (data.billing) {
      next.rechnungFirma   = cust.rechnungFirma   || data.billing.company || '';
      next.rechnungStrasse = cust.rechnungStrasse || data.billing.street  || '';
      next.rechnungPlz     = cust.rechnungPlz     || data.billing.plz     || '';
      next.rechnungOrt     = cust.rechnungOrt     || data.billing.city    || '';
    }
    BookingState.set('customer', next);

    // Letztes Fahrrad vorbefüllen (das erste in der Liste, sortiert nach
    // created_at desc auf Server-Seite)
    const bike = (data.bicycles || [])[0];
    if (bike) {
      const cur = BookingState.get('bike') || {};
      const nextBike = Object.assign({}, cur, {
        marke:          cur.marke          || bike.marke || '',
        modell:         cur.modell         || bike.modell || '',
        farbe:          cur.farbe          || bike.farbe || '',
        rahmennummer:   cur.rahmennummer   || bike.rahmennummer || '',
        leasing:        cur.leasing        || bike.leasing || '',
        leasingNr:      cur.leasingNr      || bike.leasingNr || '',
        versicherung:   cur.versicherung   || bike.versicherung || '',
        versicherungNr: cur.versicherungNr || bike.versicherungNr || ''
      });
      BookingState.set('bike', nextBike);
    }

    // Falls Customer/Bike-Screens schon im DOM gerendert sind (= User ist
    // schon auf Screen 02/11/14/17/18 als der Login durchläuft), die Inputs
    // direkt nachschieben. Auf neu betretenen Screens passiert das über
    // den OnEnter-Hook (flow.js).
    try { window.prefillFormFromState?.(); } catch {}
    try { window.prefillAddressFromState?.(); } catch {}

    return {
      logged: true,
      name: data.customer?.firstName || data.contact?.email || null,
      email: data.contact?.email || null
    };
  }

  async function logout() {
    const tok = getToken();
    if (tok) {
      try {
        await apiFetch('api/auth/logout', { method: 'POST' });
      } catch {}
    }
    clearToken();
    window.dispatchEvent(new CustomEvent('auth:changed'));
    // Profil-Vorbefüllung im BookingState zurücksetzen (nicht zerstörerisch — nur
    // ein simples Reload bringt den State zurück).
    if (window.location && window.location.reload) window.location.reload();
  }

  // ─── Banner-Render ────────────────────────────────────────────────────────
  // Zeigt entweder "Schon Kunde? Einloggen" oder "Eingeloggt als VORNAME · Abmelden"
  async function renderBanner(selector) {
    const el = document.querySelector(selector);
    if (!el) return;
    const tok = getToken();
    if (!tok) {
      el.innerHTML = `
        <div class="auth-banner auth-banner--anon">
          <span>Du bist schon Kunde? <button type="button" class="auth-banner__login">Einloggen</button> oder Account anlegen und deine Daten übernehmen.</span>
        </div>`;
      el.querySelector('.auth-banner__login')?.addEventListener('click', openLoginModal);
      return;
    }
    // Eingeloggt — Profilfetch (cached durchs Browser ggf.)
    let name = null;
    try {
      const r = await apiFetch('api/account/profile');
      if (r.ok) {
        const d = await r.json();
        name = d.customer?.firstName || d.contact?.email || 'Konto';
      }
    } catch {}
    el.innerHTML = `
      <div class="auth-banner auth-banner--logged">
        <span>Eingeloggt als <strong>${name || 'Konto'}</strong></span>
        <button type="button" class="auth-banner__account">Mein Konto</button>
        <button type="button" class="auth-banner__logout">Abmelden</button>
      </div>`;
    el.querySelector('.auth-banner__account')?.addEventListener('click', openAccountPortal);
    el.querySelector('.auth-banner__logout')?.addEventListener('click', logout);
  }

  // ─── OAuth via Popup ──────────────────────────────────────────────────────
  //
  // Öffnet einen Popup mit dem Server-Endpoint /api/auth/oauth-popup?provider=…
  // Nach erfolgreichem Login schickt die Popup-Callback-Page per postMessage
  // das Token an window.opener (= dieses Fenster). Wir speichern es in
  // localStorage und triggern Auth-Refresh (Banner + Profil-Load).
  //
  // Funktioniert standalone und im iframe. Iframe und Popup teilen dieselbe
  // spoxhub.io-Origin, daher können sie via postMessage und localStorage
  // frei reden — die äußere WP-Wrapper-Origin (radblitz.de) wird nicht
  // angefasst.
  //
  // WICHTIG: window.open MUSS synchron im Click-Handler passieren, sonst
  // blockt der Popup-Blocker. Deshalb ist diese Funktion synchron
  // (keine await vor window.open).
  function signInWithProvider(provider) {
    // Reihenfolge: SPOXHUB_API_BASE (WP-Plugin, absolut) → window.API_BASE
    // (Inline-Bootstrap) → location.pathname (echter Standalone-Fallback,
    // falls das Inline-Bootstrap fehlt oder alt ist).
    let popupBase = (typeof window.SPOXHUB_API_BASE === 'string' && window.SPOXHUB_API_BASE)
      ? window.SPOXHUB_API_BASE
      : (typeof window.API_BASE === 'string' && window.API_BASE)
        ? window.API_BASE
        : window.location.pathname;
    popupBase = popupBase.replace(/\/$/, '');
    if (!/^https?:\/\//i.test(popupBase)) {
      popupBase = window.location.origin + (popupBase.startsWith('/') ? popupBase : '/' + popupBase);
    }
    // Doppel-Slash-Schutz: /booking// oder /// zurückbauen
    popupBase = popupBase.replace(/([^:])\/+$/, '$1');
    const url = `${popupBase}/api/auth/oauth-popup?provider=${encodeURIComponent(provider)}`;
    const w = 520, h = 640;
    const x = Math.max(0, (screen.width  - w) / 2);
    const y = Math.max(0, (screen.height - h) / 2);
    const popup = window.open(url, 'spoxhub-auth', `width=${w},height=${h},left=${x},top=${y},resizable=yes,scrollbars=yes`);
    if (!popup) {
      return { error: { message: 'Popup wurde blockiert. Bitte Popups für spoxhub.io erlauben und erneut versuchen.' } };
    }
    popup.focus?.();
    attachPopupListener(popup);
    console.log('[auth] OAuth popup opened →', url);
    return { data: { popup }, error: null };
  }

  // Wartet auf das postMessage aus dem Popup-Callback (oder Popup-Close als
  // Cancel-Signal). Sowohl standalone als auch im iframe.
  function attachPopupListener(popup) {
    const targetOrigin = (function () {
      let base = (typeof window.SPOXHUB_API_BASE === 'string' && window.SPOXHUB_API_BASE) ? window.SPOXHUB_API_BASE : '';
      const m = base.match(/^https?:\/\/[^/]+/);
      if (m) return m[0];
      return window.location.origin;
    })();

    function handler(e) {
      if (e.origin !== targetOrigin) return;
      if (e.data?.type !== 'spoxhub-auth/login') return;
      const { access_token, refresh_token } = e.data;
      if (!access_token) return;
      console.log('[auth] popup returned token');
      setToken(access_token, refresh_token || undefined);
      cleanup();
      window.dispatchEvent(new CustomEvent('auth:changed'));
      applyProfileToState()
        .then(() => renderBanner('#auth-banner'))
        .catch(err => console.warn('[auth] post-login profile error:', err.message));
    }

    const watch = setInterval(() => {
      if (popup?.closed) {
        console.log('[auth] popup closed');
        cleanup();
        // Popup könnte trotzdem localStorage gesetzt haben (postMessage nicht
        // durchgekommen, z.B. Cross-Storage-Isolation). Poll einmalig.
        if (getToken()) {
          window.dispatchEvent(new CustomEvent('auth:changed'));
          applyProfileToState()
            .then(() => renderBanner('#auth-banner'))
            .catch(err => console.warn('[auth] post-close profile error:', err.message));
        }
      }
    }, 500);

    function cleanup() {
      clearInterval(watch);
      window.removeEventListener('message', handler);
    }

    window.addEventListener('message', handler);
  }

  // ─── Hash-Parser (für OAuth-Returns auf der aktuellen Page) ─────────────
  // Supabase OAuth gibt den User mit `#access_token=…&refresh_token=…`
  // zurück. Wir greifen den Hash beim Boot ab, schreiben das Token in
  // localStorage, entfernen den Hash aus der URL und feuern ein
  // 'auth:changed'-Event, damit das Banner sich aktualisiert.
  function parseHashTokens() {
    const hash = (window.location.hash || '').replace(/^#/, '');
    if (!hash.includes('access_token=')) return false;
    const p = new URLSearchParams(hash);
    const access  = p.get('access_token');
    const refresh = p.get('refresh_token');
    if (!access) return false;
    setToken(access, refresh);
    // Hash entfernen — schöner für den User und verhindert Re-Apply bei Reload
    try {
      const cleanUrl = window.location.pathname + window.location.search;
      history.replaceState(null, '', cleanUrl);
    } catch {}
    window.dispatchEvent(new CustomEvent('auth:changed'));
    console.log('[auth] hash-token captured, applied to localStorage');
    return true;
  }
  // Sofort beim Script-Load ausführen — vor jeglichem Render
  parseHashTokens();

  // ─── Login-Modal ──────────────────────────────────────────────────────────
  function openLoginModal() {
    if (document.getElementById('auth-modal')) return;
    const oauthEnabled = !!getSbClient();
    const modal = document.createElement('div');
    modal.id = 'auth-modal';
    modal.className = 'auth-modal';
    modal.innerHTML = `
      <div class="auth-modal__backdrop"></div>
      <div class="auth-modal__panel">
        <button type="button" class="auth-modal__close" aria-label="Schließen">×</button>
        <h2>Einloggen</h2>
        <p class="auth-modal__hint">Mit Passwort einloggen oder Login-Link per E-Mail anfordern.</p>
        <form class="auth-modal__form">
          <label for="auth-modal-email">E-Mail-Adresse</label>
          <input id="auth-modal-email" type="email" required autocomplete="email" placeholder="dein.name@beispiel.de" />
          <label for="auth-modal-pw">Passwort <span class="auth-modal__label-hint">(optional)</span></label>
          <input id="auth-modal-pw" type="password" autocomplete="current-password" placeholder="Leer lassen für Login-Link" />
          <button type="submit" class="auth-modal__submit" data-mode="password">Einloggen</button>
          <button type="button" class="auth-modal__linkbtn" data-magic-link>Stattdessen Login-Link senden</button>
          <div class="auth-modal__status" aria-live="polite"></div>
        </form>
        ${oauthEnabled && OAUTH_PROVIDERS.length ? `
          <div class="auth-modal__divider"><span>oder</span></div>
          <div class="auth-modal__oauth">
            ${OAUTH_PROVIDERS.map(p => {
              const m = PROVIDER_META[p];
              if (!m) return '';
              return `
                <button type="button" class="auth-modal__oauth-btn" data-provider="${p}">
                  ${m.svg}
                  <span>${m.label}</span>
                </button>`;
            }).join('')}
          </div>` : ''}
      </div>`;
    document.body.appendChild(modal);

    // OAuth-Buttons verkabeln — SYNCHRONER Handler (kein async!), damit
    // window.open direkt im User-Click aufgerufen wird und der Popup-
    // Blocker nichts blockt.
    modal.querySelectorAll('.auth-modal__oauth-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const provider = btn.dataset.provider;
        btn.disabled = true;
        const status = modal.querySelector('.auth-modal__status');
        if (status) status.textContent = `Öffne ${provider === 'google' ? 'Google' : 'Apple'}-Login …`;
        const { error } = signInWithProvider(provider);
        if (error) {
          if (status) status.textContent = `Fehler: ${error.message || error}`;
          btn.disabled = false;
          return;
        }
        // Popup läuft. Login-Success → auth:changed-Event → Modal schließen
        const onAuth = () => {
          window.removeEventListener('auth:changed', onAuth);
          if (status) status.textContent = 'Eingeloggt — schließe …';
          setTimeout(() => modal.remove(), 400);
        };
        window.addEventListener('auth:changed', onAuth);
      });
    });

    const close = () => modal.remove();
    modal.querySelector('.auth-modal__close').addEventListener('click', close);
    modal.querySelector('.auth-modal__backdrop').addEventListener('click', close);

    const form     = modal.querySelector('.auth-modal__form');
    const submit   = modal.querySelector('.auth-modal__submit');
    const statusEl = modal.querySelector('.auth-modal__status');
    const input    = modal.querySelector('#auth-modal-email');
    const pwInput  = modal.querySelector('#auth-modal-pw');
    const magicBtn = modal.querySelector('[data-magic-link]');
    input.focus();

    // CTA-Label wechselt je nach Modus: leer=Magic-Link, gefüllt=Passwort
    const syncCta = () => {
      if (pwInput.value.trim()) {
        submit.textContent = 'Einloggen';
        submit.dataset.mode = 'password';
        magicBtn.style.display = '';
      } else {
        submit.textContent = 'Login-Link senden';
        submit.dataset.mode = 'magic';
        magicBtn.style.display = 'none';
      }
    };
    pwInput.addEventListener('input', syncCta);
    syncCta();

    async function sendMagicLink(email) {
      submit.disabled = true;
      magicBtn.disabled = true;
      statusEl.textContent = 'Prüfe …';
      try {
        const lookupR = await fetch('api/auth/lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email })
        });
        const lookup = lookupR.ok ? await lookupR.json() : { existsAsContact: false };
        if (lookup.existsAsContact && lookup.firstName) {
          statusEl.textContent = `Hallo ${lookup.firstName}, ich sende dir den Login-Link …`;
        } else if (lookup.existsAsContact) {
          statusEl.textContent = 'Bestandskunde erkannt — Login-Link unterwegs …';
        } else {
          statusEl.textContent = 'Login-Link unterwegs … (neuer Account wird angelegt)';
        }
        const sendR = await fetch('api/auth/magic-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email })
        });
        if (sendR.ok) {
          statusEl.innerHTML = `<strong>✓ E-Mail unterwegs.</strong> Schau in dein Postfach. Der Link öffnet diese Seite eingeloggt.`;
        } else {
          statusEl.textContent = 'Versand fehlgeschlagen — bitte später erneut versuchen.';
        }
      } catch {
        statusEl.textContent = 'Netzwerk-Fehler — bitte später erneut versuchen.';
      } finally {
        submit.disabled = false;
        magicBtn.disabled = false;
      }
    }

    async function signInWithPassword(email, password) {
      const sb = getSbClient();
      if (!sb) {
        statusEl.textContent = 'Passwort-Login nicht verfügbar. Bitte Login-Link nutzen.';
        return;
      }
      submit.disabled = true;
      magicBtn.disabled = true;
      statusEl.textContent = 'Melde an …';
      try {
        const { data, error } = await sb.auth.signInWithPassword({ email, password });
        if (error) {
          const msg = /Invalid login credentials/i.test(error.message || '')
            ? 'E-Mail oder Passwort stimmt nicht.'
            : `Login fehlgeschlagen: ${error.message}`;
          statusEl.textContent = msg;
          submit.disabled = false;
          magicBtn.disabled = false;
          return;
        }
        const s = data?.session;
        if (!s?.access_token) throw new Error('Keine Session zurückgegeben.');
        setToken(s.access_token, s.refresh_token);
        window.dispatchEvent(new CustomEvent('auth:changed'));
        statusEl.innerHTML = '<strong>✓ Eingeloggt.</strong>';
        setTimeout(() => modal.remove(), 400);
      } catch (err) {
        statusEl.textContent = `Fehler: ${err.message || err}`;
        submit.disabled = false;
        magicBtn.disabled = false;
      }
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = input.value.trim().toLowerCase();
      if (!email || !email.includes('@')) {
        statusEl.textContent = 'Bitte gültige E-Mail eintragen.';
        return;
      }
      const pw = pwInput.value;
      if (submit.dataset.mode === 'password' && pw) {
        await signInWithPassword(email, pw);
      } else {
        await sendMagicLink(email);
      }
    });

    magicBtn.addEventListener('click', async () => {
      const email = input.value.trim().toLowerCase();
      if (!email || !email.includes('@')) {
        statusEl.textContent = 'Bitte gültige E-Mail eintragen.';
        input.focus();
        return;
      }
      await sendMagicLink(email);
    });
  }

  // Auto-Banner bei "auth:changed" neu rendern (mehrere Banner gleichzeitig OK)
  window.addEventListener('auth:changed', () => {
    document.querySelectorAll('[data-auth-banner]').forEach(el => renderBanner('#' + el.id || ''));
  });

  // Profil-Prefill nach JEDEM Login-Event nachziehen — egal über welchen Pfad
  // der Token gesetzt wurde (Popup, Hash-Return, Magic-Link-Callback, iframe-
  // postMessage, Login-während-der-Session). Ohne das bleibt BookingState.customer
  // leer, wenn der Token nach dem Boot ankommt → Screens 17/18 nicht vorbefüllt.
  // Bei Logout (kein Token) ist applyProfileToState ein No-op.
  let _lastProfiledToken = null;
  window.addEventListener('auth:changed', () => {
    const tok = getToken();
    if (!tok) { _lastProfiledToken = null; return; }
    if (tok === _lastProfiledToken) return; // schon geladen — kein Doppel-Fetch
    _lastProfiledToken = tok;
    applyProfileToState().catch(err => console.warn('[auth] auth:changed profile error:', err.message));
  });

  // ─── Identity-Linking + Passwort-Set (Onboarding-Modal) ───────────────────

  // Setzt die supabase-js-Client-Session aus dem Token im localStorage,
  // damit `sb.auth.linkIdentity` und `sb.auth.updateUser` autorisiert sind.
  async function primeSbSession() {
    const sb = getSbClient();
    if (!sb) return null;
    const access = getToken();
    if (!access) return null;
    const refresh = (function () { try { return localStorage.getItem(REFRESH_KEY); } catch { return null; } })();
    try {
      await sb.auth.setSession({ access_token: access, refresh_token: refresh || '' });
    } catch (err) {
      console.warn('[auth] setSession failed:', err.message);
    }
    return sb;
  }

  // Verknüpft einen weiteren Provider mit dem eingeloggten Account (Popup).
  async function linkIdentity(provider) {
    const sb = await primeSbSession();
    if (!sb) return { error: { message: 'nicht eingeloggt' } };
    let popupBase = (typeof window.SPOXHUB_API_BASE === 'string' && window.SPOXHUB_API_BASE)
      ? window.SPOXHUB_API_BASE
      : (typeof window.API_BASE === 'string' && window.API_BASE) ? window.API_BASE : window.location.pathname;
    popupBase = popupBase.replace(/\/$/, '');
    if (!/^https?:\/\//i.test(popupBase)) {
      popupBase = window.location.origin + (popupBase.startsWith('/') ? popupBase : '/' + popupBase);
    }
    popupBase = popupBase.replace(/([^:])\/+$/, '$1');
    const redirectTo = `${popupBase}/api/auth/popup-callback`;

    const { data, error } = await sb.auth.linkIdentity({
      provider,
      options: { redirectTo, skipBrowserRedirect: true }
    });
    if (error || !data?.url) return { error: error || { message: 'kein URL erhalten' } };

    const w = 520, h = 640;
    const x = Math.max(0, (screen.width  - w) / 2);
    const y = Math.max(0, (screen.height - h) / 2);
    const popup = window.open(data.url, 'spoxhub-link', `width=${w},height=${h},left=${x},top=${y},resizable=yes,scrollbars=yes`);
    if (!popup) return { error: { message: 'Popup wurde blockiert' } };
    popup.focus?.();
    attachPopupListener(popup);
    return { data: { popup }, error: null };
  }

  // Setzt / ändert das Passwort. Danach kann sich der User auch klassisch
  // mit Email+Passwort einloggen (zusätzlich zum Magic Link).
  async function setPassword(newPassword) {
    const sb = await primeSbSession();
    if (!sb) return { error: { message: 'nicht eingeloggt' } };
    if (!newPassword || newPassword.length < 8) {
      return { error: { message: 'Passwort muss mindestens 8 Zeichen haben' } };
    }
    const { error } = await sb.auth.updateUser({ password: newPassword });
    if (error) return { error };
    return { ok: true };
  }

  // Onboarding als abgeschlossen markieren.
  async function completeOnboarding() {
    try {
      const r = await apiFetch('api/account/complete-onboarding', { method: 'POST' });
      return { ok: r.ok };
    } catch (err) { return { error: err }; }
  }

  // Verknüpfte Providers laden.
  async function getIdentities() {
    try {
      const r = await apiFetch('api/account/identities');
      if (!r.ok) return { identities: [], hasPassword: false };
      return await r.json();
    } catch { return { identities: [], hasPassword: false }; }
  }

  // ─── Onboarding-Modal ─────────────────────────────────────────────────────
  // Zeigt Willkommen + Bestandsdaten + Verknüpfen-Optionen + Passwort-Feld.

  async function openOnboardingModal(profile) {
    if (document.getElementById('onboard-modal')) return;
    if (!profile) {
      try { const r = await apiFetch('api/account/profile'); if (r.ok) profile = await r.json(); }
      catch (_) {}
    }
    const identInfo = await getIdentities();
    const providersLinked = new Set((identInfo.identities || []).map(i => i.provider));

    const first = profile?.customer?.firstName || '';
    const greet = first
      ? `Willkommen zurück, ${first}!`
      : `Willkommen bei Radblitz!`;

    const bikeSummary = (profile?.bicycles || [])[0];
    const bikeText = bikeSummary
      ? `${bikeSummary.marke || ''} ${bikeSummary.modell || ''}`.trim() || 'gespeichert'
      : null;

    const addrText = profile?.address?.street
      ? `${profile.address.street}, ${profile.address.plz || ''} ${profile.address.city || ''}`.trim()
      : null;

    const modal = document.createElement('div');
    modal.id = 'onboard-modal';
    modal.className = 'auth-modal';
    modal.innerHTML = `
      <div class="auth-modal__backdrop"></div>
      <div class="auth-modal__panel onboard-panel">
        <h2>${escapeHtml(greet)}</h2>
        <p class="auth-modal__hint">Deine bei uns gespeicherten Daten sind übernommen:</p>
        <ul class="onboard-summary">
          ${addrText ? `<li><strong>Adresse:</strong> ${escapeHtml(addrText)}</li>` : ''}
          ${bikeText ? `<li><strong>Fahrrad:</strong> ${escapeHtml(bikeText)}</li>` : ''}
          ${(!addrText && !bikeText) ? '<li>Neuer Account — noch keine Buchungsdaten hinterlegt.</li>' : ''}
        </ul>

        <div class="onboard-section">
          <h3>Beim nächsten Mal schneller einloggen</h3>
          <div class="onboard-providers">
            ${(OAUTH_PROVIDERS || []).map(p => {
              const meta = PROVIDER_META[p]; if (!meta) return '';
              const linked = providersLinked.has(p);
              return `
                <button type="button" class="auth-modal__oauth-btn onboard-link-btn ${linked ? 'is-linked' : ''}" data-link-provider="${p}" ${linked ? 'disabled' : ''}>
                  ${meta.svg}
                  <span>${linked ? '✓ Mit ' + (p === 'google' ? 'Google' : 'Apple') + ' verbunden' : meta.label.replace('fortfahren', 'verbinden')}</span>
                </button>`;
            }).join('')}
          </div>
        </div>

        <div class="onboard-section">
          <h3>Optional: Passwort setzen</h3>
          <p class="auth-modal__hint">Damit kannst du dich später auch klassisch mit E-Mail + Passwort einloggen (min. 8 Zeichen).</p>
          <div class="onboard-password">
            <input type="password" id="onboard-pw" autocomplete="new-password" placeholder="Neues Passwort" minlength="8" />
            <button type="button" class="auth-modal__submit onboard-pw-btn" data-set-password>Passwort setzen</button>
          </div>
          <div class="onboard-pw-status auth-modal__status" aria-live="polite"></div>
        </div>

        <div class="onboard-footer">
          <button type="button" class="auth-modal__submit" data-finish>Weiter zum Buchen</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    modal.querySelectorAll('[data-link-provider]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const provider = btn.dataset.linkProvider;
        btn.disabled = true;
        const { error } = await linkIdentity(provider);
        if (error) {
          console.error('[auth] linkIdentity error:', error.message);
          btn.disabled = false;
          return;
        }
        // Beim Erfolg refresht auth:changed das Modal (via re-open unten).
        const onAuth = () => {
          window.removeEventListener('auth:changed', onAuth);
          modal.remove();
          setTimeout(() => openOnboardingModal(null), 200);
        };
        window.addEventListener('auth:changed', onAuth);
      });
    });

    const pwStatus = modal.querySelector('.onboard-pw-status');
    modal.querySelector('[data-set-password]').addEventListener('click', async () => {
      const pw = modal.querySelector('#onboard-pw').value;
      pwStatus.textContent = 'Speichere …';
      const { error } = await setPassword(pw);
      if (error) { pwStatus.textContent = 'Fehler: ' + (error.message || error); return; }
      pwStatus.innerHTML = '<strong>✓ Passwort gesetzt.</strong>';
    });

    modal.querySelector('[data-finish]').addEventListener('click', async () => {
      await completeOnboarding();
      modal.remove();
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Hook: nach jedem Login-Erfolg profile checken, ggf. Onboarding zeigen
  async function maybeShowOnboarding() {
    if (!getToken()) return;
    try {
      const r = await apiFetch('api/account/profile');
      if (!r.ok) return;
      const profile = await r.json();
      if (!profile.customer?.onboardingCompletedAt) {
        openOnboardingModal(profile);
      }
    } catch (err) { console.warn('[auth] maybeShowOnboarding:', err.message); }
  }
  // Nach jedem auth:changed prüfen (nach frischem Login getriggert)
  window.addEventListener('auth:changed', () => {
    if (getToken()) setTimeout(maybeShowOnboarding, 300);
  });

  // ─── Account-Portal (Termine + Sicherheit) ───────────────────────────────

  async function fetchBookings() {
    const r = await apiFetch('api/account/bookings');
    return r.ok ? r.json() : { bookings: [] };
  }

  async function cancelBooking(recordId, reason) {
    const r = await apiFetch(`api/account/bookings/${encodeURIComponent(recordId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason })
    });
    return r.ok ? { ok: true, ...(await r.json()) } : { ok: false, ...(await r.json().catch(() => ({}))) };
  }

  async function unlinkIdentity(provider) {
    const r = await apiFetch(`api/account/identities/${encodeURIComponent(provider)}`, {
      method: 'DELETE'
    });
    return r.ok ? { ok: true } : { ok: false, ...(await r.json().catch(() => ({}))) };
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      return d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch { return iso; }
  }

  function fmtEUR(n) {
    if (n == null || Number.isNaN(Number(n))) return '';
    return Number(n).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
  }

  function renderBookingsList(bookings) {
    if (!bookings.length) {
      return '<p class="portal-empty">Noch keine Buchungen — dein erster Termin erscheint hier nach der Buchung.</p>';
    }
    const now = Date.now();
    const upcoming = bookings.filter(b => b.selectedSlot && new Date(b.selectedSlot).getTime() > now);
    const past     = bookings.filter(b => !b.selectedSlot || new Date(b.selectedSlot).getTime() <= now);

    const row = b => {
      const svc = [b.serviceType, b.services].filter(Boolean).join(' · ');
      const bike = [b.bikeMake, b.bikeModel].filter(Boolean).join(' ') || '';
      const price = fmtEUR(b.estimatedPrice);
      const slotMs = b.selectedSlot ? new Date(b.selectedSlot).getTime() : 0;
      const isFuture = slotMs > now;
      const statusBadge = b.status
        ? `<span class="portal-badge portal-badge--${escapeHtml(String(b.status).toLowerCase())}">${escapeHtml(b.status)}</span>`
        : (b.source === 'etermin' && !isFuture
            ? `<span class="portal-badge">Historie</span>`
            : '');
      let cancelBtn = '';
      if (b.cancellable) {
        cancelBtn = `<button type="button" class="portal-cancel-btn" data-cancel="${escapeHtml(b.id)}">Stornieren</button>`;
      } else if (isFuture && !(b.status && /cancel|refund/i.test(b.status))) {
        cancelBtn = `<span class="portal-cutoff-hint">Storno über Kunden-Konto nicht mehr möglich</span>`;
      }
      return `
        <li class="portal-booking-row">
          <div class="portal-booking-main">
            <div class="portal-booking-date">${escapeHtml(fmtDate(b.selectedSlot))}</div>
            <div class="portal-booking-svc">${escapeHtml(svc || '—')}</div>
            ${bike ? `<div class="portal-booking-sub">${escapeHtml(bike)}</div>` : ''}
            ${b.address ? `<div class="portal-booking-sub">${escapeHtml(b.address)}</div>` : ''}
          </div>
          <div class="portal-booking-side">
            ${price ? `<div class="portal-booking-price">${escapeHtml(price)}</div>` : ''}
            ${statusBadge}
            ${cancelBtn}
          </div>
        </li>`;
    };

    return `
      ${upcoming.length ? `
        <h4>Bevorstehend</h4>
        <ul class="portal-bookings">${upcoming.map(row).join('')}</ul>` : '<p class="portal-empty">Keine bevorstehenden Termine.</p>'}
      ${past.length ? `
        <h4>Historie</h4>
        <ul class="portal-bookings portal-bookings--past">${past.slice(0, 20).map(row).join('')}</ul>` : ''}
    `;
  }

  function renderSecurityTab(identitiesRes) {
    const ids = identitiesRes?.identities || [];
    const hasPassword = !!identitiesRes?.hasPassword;
    const linked = new Set(ids.map(i => i.provider));
    return `
      <h4>Verknüpfte Login-Methoden</h4>
      <ul class="portal-idents">
        ${(OAUTH_PROVIDERS || []).map(p => {
          const meta = PROVIDER_META[p]; if (!meta) return '';
          const isLinked = linked.has(p);
          return `
            <li class="portal-ident-row">
              <span class="portal-ident-label">${meta.svg}<span>${p === 'google' ? 'Google' : 'Apple'}</span></span>
              ${isLinked
                ? `<button type="button" class="portal-unlink-btn" data-unlink="${p}">Entkoppeln</button>`
                : `<button type="button" class="auth-modal__oauth-btn portal-link-btn" data-link-provider="${p}">Verknüpfen</button>`}
            </li>`;
        }).join('')}
      </ul>
      <h4>Passwort ${hasPassword ? 'ändern' : 'setzen'}</h4>
      <div class="onboard-password portal-pw">
        <input type="password" id="portal-pw" autocomplete="new-password" placeholder="Neues Passwort (min. 8 Zeichen)" minlength="8" />
        <button type="button" class="auth-modal__submit" data-set-password>${hasPassword ? 'Passwort ändern' : 'Passwort setzen'}</button>
      </div>
      <div class="portal-status auth-modal__status" data-security-status aria-live="polite"></div>
    `;
  }

  async function openAccountPortal() {
    if (document.getElementById('portal-modal')) return;
    const modal = document.createElement('div');
    modal.id = 'portal-modal';
    modal.className = 'auth-modal';
    modal.innerHTML = `
      <div class="auth-modal__backdrop"></div>
      <div class="auth-modal__panel portal-panel">
        <button type="button" class="auth-modal__close" aria-label="Schließen">×</button>
        <h2>Mein Konto</h2>
        <div class="portal-tabs" role="tablist">
          <button type="button" class="portal-tab is-active" data-tab="bookings" role="tab">Meine Termine</button>
          <button type="button" class="portal-tab" data-tab="profile" role="tab">Stammdaten</button>
          <button type="button" class="portal-tab" data-tab="bicycles" role="tab">Fahrräder</button>
          <button type="button" class="portal-tab" data-tab="security" role="tab">Sicherheit</button>
        </div>
        <div class="portal-tabpanel" data-panel="bookings"><p class="portal-loading">Lade Termine …</p></div>
        <div class="portal-tabpanel" data-panel="profile" hidden><p class="portal-loading">Lade …</p></div>
        <div class="portal-tabpanel" data-panel="bicycles" hidden><p class="portal-loading">Lade …</p></div>
        <div class="portal-tabpanel" data-panel="security" hidden><p class="portal-loading">Lade …</p></div>
      </div>`;
    document.body.appendChild(modal);

    const close = () => modal.remove();
    modal.querySelector('.auth-modal__close').addEventListener('click', close);
    modal.querySelector('.auth-modal__backdrop').addEventListener('click', close);

    const showTab = (name) => {
      modal.querySelectorAll('.portal-tab').forEach(t => t.classList.toggle('is-active', t.dataset.tab === name));
      modal.querySelectorAll('.portal-tabpanel').forEach(p => { p.hidden = p.dataset.panel !== name; });
    };
    modal.querySelectorAll('.portal-tab').forEach(t => {
      t.addEventListener('click', () => showTab(t.dataset.tab));
    });

    // ─ Bookings-Tab laden ─
    const bookingsPanel = modal.querySelector('[data-panel="bookings"]');
    try {
      const data = await fetchBookings();
      bookingsPanel.innerHTML = renderBookingsList(data.bookings || []);
      bookingsPanel.querySelectorAll('[data-cancel]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const recId = btn.dataset.cancel;
          const reason = window.prompt('Grund für die Stornierung (optional):', 'Kunde storniert');
          if (reason === null) return;
          btn.disabled = true;
          btn.textContent = 'Storniere …';
          const r = await cancelBooking(recId, reason || 'Kunde storniert');
          if (r.ok) {
            const row = btn.closest('.portal-booking-row');
            row.classList.add('portal-booking-row--cancelled');
            btn.replaceWith(Object.assign(document.createElement('span'), {
              className: 'portal-badge portal-badge--cancelled',
              textContent: r.result?.refund?.ok ? 'Storniert · Refund läuft' : 'Storniert'
            }));
          } else {
            btn.disabled = false;
            btn.textContent = 'Stornieren';
            const msg = r.error === 'cutoff_exceeded'
              ? `Storno über das Konto nur bis ${r.cutoffHours || 24}h vor dem Termin. Bitte per E-Mail oder Telefon.`
              : `Storno fehlgeschlagen: ${r.error || 'unbekannter Fehler'}`;
            alert(msg);
          }
        });
      });
    } catch (err) {
      bookingsPanel.innerHTML = `<p class="portal-empty">Termine konnten nicht geladen werden: ${escapeHtml(err.message)}</p>`;
    }

    // ─ Security-Tab lazy laden beim ersten Klick ─
    let securityLoaded = false;
    const loadSecurity = async () => {
      if (securityLoaded) return;
      securityLoaded = true;
      await primeSbSession();
      const panel = modal.querySelector('[data-panel="security"]');
      try {
        const idents = await getIdentities();
        panel.innerHTML = renderSecurityTab(idents);
        const statusEl = panel.querySelector('[data-security-status]');
        // Unlink
        panel.querySelectorAll('[data-unlink]').forEach(btn => {
          btn.addEventListener('click', async () => {
            if (!confirm(`${btn.dataset.unlink === 'google' ? 'Google' : 'Apple'}-Verknüpfung wirklich lösen?`)) return;
            btn.disabled = true;
            const r = await unlinkIdentity(btn.dataset.unlink);
            if (r.ok) {
              statusEl.innerHTML = '<strong>✓ Verknüpfung entfernt.</strong>';
              securityLoaded = false; loadSecurity();
            } else {
              btn.disabled = false;
              statusEl.textContent = r.error === 'last_login_method'
                ? 'Kann nicht entkoppeln — sonst hättest du keine andere Login-Methode. Bitte erst Passwort setzen oder anderen Provider verknüpfen.'
                : `Fehler: ${r.error || 'unbekannt'}`;
            }
          });
        });
        // Link (analog Onboarding)
        panel.querySelectorAll('[data-link-provider]').forEach(btn => {
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            statusEl.textContent = 'Verknüpfe …';
            const { error } = await linkIdentity(btn.dataset.linkProvider);
            if (error) {
              statusEl.textContent = `Fehler: ${error.message || error}`;
              btn.disabled = false;
            } else {
              statusEl.innerHTML = '<strong>✓ Verknüpft.</strong>';
              securityLoaded = false; loadSecurity();
            }
          });
        });
        // Passwort
        const pwBtn = panel.querySelector('[data-set-password]');
        pwBtn?.addEventListener('click', async () => {
          const pw = panel.querySelector('#portal-pw').value;
          if (!pw || pw.length < 8) { statusEl.textContent = 'Mindestens 8 Zeichen.'; return; }
          pwBtn.disabled = true;
          statusEl.textContent = 'Speichere …';
          const { error } = await setPassword(pw);
          if (error) {
            statusEl.textContent = `Fehler: ${error.message || error}`;
            pwBtn.disabled = false;
          } else {
            statusEl.innerHTML = '<strong>✓ Passwort gespeichert.</strong>';
            panel.querySelector('#portal-pw').value = '';
            pwBtn.disabled = false;
            securityLoaded = false; loadSecurity();
          }
        });
      } catch (err) {
        panel.innerHTML = `<p class="portal-empty">Sicherheits-Einstellungen konnten nicht geladen werden: ${escapeHtml(err.message)}</p>`;
      }
    };
    modal.querySelector('[data-tab="security"]').addEventListener('click', loadSecurity);

    // ─ Profile-Tab (Stammdaten) ─
    let profileLoaded = false;
    const loadProfile = async () => {
      if (profileLoaded) return;
      profileLoaded = true;
      const panel = modal.querySelector('[data-panel="profile"]');
      try {
        const r = await apiFetch('api/account/profile');
        const p = r.ok ? await r.json() : { customer:{}, contact:{}, address:{} };
        panel.innerHTML = `
          <div class="portal-form">
            <div class="portal-form-row">
              <label>Vorname<input type="text" data-field="firstName" value="${escapeHtml(p.customer?.firstName || '')}"></label>
              <label>Nachname<input type="text" data-field="lastName" value="${escapeHtml(p.customer?.lastName || '')}"></label>
            </div>
            <label>E-Mail<input type="email" value="${escapeHtml(p.contact?.email || '')}" disabled></label>
            <label>Telefon<input type="tel" data-field="phone" value="${escapeHtml(p.contact?.phone || '')}" placeholder="+49 …"></label>
            <h4>Adresse</h4>
            <label>Straße + Nr.<input type="text" data-field="street" value="${escapeHtml(p.address?.street || '')}"></label>
            <div class="portal-form-row">
              <label class="portal-form-narrow">PLZ<input type="text" data-field="plz" value="${escapeHtml(p.address?.plz || '')}"></label>
              <label>Ort<input type="text" data-field="city" value="${escapeHtml(p.address?.city || '')}"></label>
            </div>
            <button type="button" class="auth-modal__submit" data-save-profile>Speichern</button>
            <div class="portal-status auth-modal__status" data-profile-status aria-live="polite"></div>
          </div>
        `;
        const statusEl = panel.querySelector('[data-profile-status]');
        panel.querySelector('[data-save-profile]').addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          const val = k => panel.querySelector(`[data-field="${k}"]`)?.value.trim() || '';
          const body = {
            firstName: val('firstName'),
            lastName:  val('lastName'),
            phone:     val('phone'),
            address: {
              street: val('street'),
              plz:    val('plz'),
              city:   val('city')
            }
          };
          btn.disabled = true;
          statusEl.textContent = 'Speichere …';
          const r = await apiFetch('api/account/profile', {
            method:'PATCH',
            headers:{ 'Content-Type':'application/json' },
            body: JSON.stringify(body)
          });
          if (r.ok) {
            const j = await r.json();
            statusEl.innerHTML = `<strong>✓ Gespeichert.</strong>${j.airtableSynced ? '' : ' <span style="opacity:.6">(Airtable-Sync fehlgeschlagen — Support informieren)</span>'}`;
            // BookingState-Prefill nachziehen
            if (window.Auth?.applyProfileToState) window.Auth.applyProfileToState().catch(()=>{});
          } else {
            const j = await r.json().catch(()=>({}));
            statusEl.textContent = `Fehler: ${j.error || r.status}`;
          }
          btn.disabled = false;
        });
      } catch (err) {
        panel.innerHTML = `<p class="portal-empty">Stammdaten konnten nicht geladen werden: ${escapeHtml(err.message)}</p>`;
      }
    };
    modal.querySelector('[data-tab="profile"]').addEventListener('click', loadProfile);

    // ─ Bicycles-Tab (Fahrräder) ─
    let bicyclesLoaded = false;
    const loadBicycles = async () => {
      if (bicyclesLoaded) return;
      bicyclesLoaded = true;
      const panel = modal.querySelector('[data-panel="bicycles"]');
      const render = (list) => {
        panel.innerHTML = `
          <ul class="portal-bikes">
            ${(list || []).length === 0
              ? '<li class="portal-empty">Noch kein Fahrrad hinterlegt. Neues Fahrrad hinzufügen:</li>'
              : list.map(b => `
                <li class="portal-bike-row" data-bike-id="${escapeHtml(b.id)}">
                  <div class="portal-bike-main">
                    <div class="portal-bike-title">${escapeHtml([b.marke, b.modell].filter(Boolean).join(' ') || 'Fahrrad')}</div>
                    ${b.farbe ? `<div class="portal-bike-sub">Farbe: ${escapeHtml(b.farbe)}</div>` : ''}
                    ${b.rahmennummer ? `<div class="portal-bike-sub">Rahmen-Nr.: ${escapeHtml(b.rahmennummer)}</div>` : ''}
                    ${b.leasing ? `<div class="portal-bike-sub">Leasing: ${escapeHtml(b.leasing)} ${b.leasingNr ? '· ' + escapeHtml(b.leasingNr) : ''}</div>` : ''}
                    ${b.versicherung ? `<div class="portal-bike-sub">Versicherung: ${escapeHtml(b.versicherung)} ${b.versicherungNr ? '· ' + escapeHtml(b.versicherungNr) : ''}</div>` : ''}
                  </div>
                  <div class="portal-bike-side">
                    <button type="button" class="portal-bike-edit" data-edit>Bearbeiten</button>
                    <button type="button" class="portal-bike-delete" data-delete>Löschen</button>
                  </div>
                </li>`).join('')}
          </ul>
          <button type="button" class="auth-modal__submit" data-add-bike>+ Fahrrad hinzufügen</button>
          <div class="portal-status auth-modal__status" data-bikes-status aria-live="polite"></div>
        `;
        wireBikeActions(list || []);
      };
      const bikeForm = (bike = {}) => `
        <div class="portal-bike-form">
          <h4>${bike.id ? 'Fahrrad bearbeiten' : 'Neues Fahrrad'}</h4>
          <div class="portal-form-row">
            <label>Marke*<input type="text" data-bf="marke" value="${escapeHtml(bike.marke || '')}"></label>
            <label>Modell<input type="text" data-bf="modell" value="${escapeHtml(bike.modell || '')}"></label>
          </div>
          <div class="portal-form-row">
            <label>Farbe<input type="text" data-bf="farbe" value="${escapeHtml(bike.farbe || '')}"></label>
            <label>Rahmen-Nr.<input type="text" data-bf="rahmennummer" value="${escapeHtml(bike.rahmennummer || '')}"></label>
          </div>
          <div class="portal-form-row">
            <label>Leasing-Anbieter<input type="text" data-bf="leasing" value="${escapeHtml(bike.leasing || '')}"></label>
            <label>Leasing-Nr.<input type="text" data-bf="leasingNr" value="${escapeHtml(bike.leasingNr || '')}"></label>
          </div>
          <div class="portal-form-row">
            <label>Versicherung<input type="text" data-bf="versicherung" value="${escapeHtml(bike.versicherung || '')}"></label>
            <label>Versicherungs-Nr.<input type="text" data-bf="versicherungNr" value="${escapeHtml(bike.versicherungNr || '')}"></label>
          </div>
          <div class="portal-bike-form-actions">
            <button type="button" class="auth-modal__submit" data-save-bike>${bike.id ? 'Änderungen speichern' : 'Anlegen'}</button>
            <button type="button" class="portal-cancel-btn" data-cancel-bike>Abbrechen</button>
          </div>
          <div class="portal-status auth-modal__status" data-bike-form-status aria-live="polite"></div>
        </div>`;

      const wireBikeActions = (list) => {
        panel.querySelector('[data-add-bike]')?.addEventListener('click', () => {
          panel.innerHTML = bikeForm();
          wireFormActions(null);
        });
        panel.querySelectorAll('[data-edit]').forEach(btn => {
          btn.addEventListener('click', () => {
            const row = btn.closest('.portal-bike-row');
            const b = list.find(x => String(x.id) === row.dataset.bikeId);
            panel.innerHTML = bikeForm(b || {});
            wireFormActions(b?.id || null);
          });
        });
        panel.querySelectorAll('[data-delete]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const row = btn.closest('.portal-bike-row');
            if (!confirm('Fahrrad wirklich löschen?')) return;
            btn.disabled = true;
            const r = await apiFetch(`api/account/bicycles/${encodeURIComponent(row.dataset.bikeId)}`, { method:'DELETE' });
            if (r.ok) {
              const fresh = await apiFetch('api/account/bicycles').then(x => x.json());
              render(fresh.bicycles);
            } else {
              btn.disabled = false;
              alert('Löschen fehlgeschlagen.');
            }
          });
        });
      };

      const wireFormActions = (bikeId) => {
        const status = panel.querySelector('[data-bike-form-status]');
        panel.querySelector('[data-cancel-bike]').addEventListener('click', async () => {
          const fresh = await apiFetch('api/account/bicycles').then(x => x.json());
          render(fresh.bicycles);
        });
        panel.querySelector('[data-save-bike]').addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          const val = k => panel.querySelector(`[data-bf="${k}"]`)?.value.trim() || '';
          const body = {};
          for (const k of ['marke','modell','farbe','rahmennummer','leasing','leasingNr','versicherung','versicherungNr']) {
            body[k] = val(k);
          }
          if (!body.marke) { status.textContent = 'Marke ist Pflichtfeld.'; return; }
          btn.disabled = true;
          status.textContent = 'Speichere …';
          const url = bikeId ? `api/account/bicycles/${encodeURIComponent(bikeId)}` : 'api/account/bicycles';
          const method = bikeId ? 'PATCH' : 'POST';
          const r = await apiFetch(url, {
            method, headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(body)
          });
          if (r.ok) {
            const fresh = await apiFetch('api/account/bicycles').then(x => x.json());
            render(fresh.bicycles);
            if (window.Auth?.applyProfileToState) window.Auth.applyProfileToState().catch(()=>{});
          } else {
            const j = await r.json().catch(()=>({}));
            status.textContent = `Fehler: ${j.error || r.status}`;
            btn.disabled = false;
          }
        });
      };

      try {
        const j = await apiFetch('api/account/bicycles').then(x => x.json());
        render(j.bicycles || []);
      } catch (err) {
        panel.innerHTML = `<p class="portal-empty">Fahrräder konnten nicht geladen werden: ${escapeHtml(err.message)}</p>`;
      }
    };
    modal.querySelector('[data-tab="bicycles"]').addEventListener('click', loadBicycles);
  }

  // ─── Bike-Chooser für Screen 11 (bike-brand) ──────────────────────────────
  // Wenn eingeloggt + >0 Bikes: Cards zum Auswählen oben im Screen.
  // Klick fillt BookingState.bike und ruft prefillFormFromState().
  async function renderBikeChooser() {
    const container = document.querySelector('[data-bike-chooser]');
    if (!container || !getToken()) return;
    try {
      const r = await apiFetch('api/account/bicycles');
      if (!r.ok) return;
      const { bicycles } = await r.json();
      if (!bicycles || bicycles.length === 0) return;

      const current = (BookingState?.get('bike') || {});
      const matchIdx = bicycles.findIndex(b =>
        (b.marke || '') === (current.marke || '') &&
        (b.modell || '') === (current.modell || '')
      );

      container.classList.remove('hidden');
      container.innerHTML = `
        <h3 class="bike-chooser__title">Welches Fahrrad?</h3>
        <div class="bike-chooser__grid">
          ${bicycles.map((b, i) => `
            <button type="button" class="bike-chooser__card ${i === matchIdx ? 'is-selected' : ''}" data-bike-idx="${i}">
              <span class="bike-chooser__label">${escapeHtml([b.marke, b.modell].filter(Boolean).join(' ') || 'Fahrrad')}</span>
              ${b.farbe ? `<span class="bike-chooser__sub">${escapeHtml(b.farbe)}</span>` : ''}
            </button>`).join('')}
          <button type="button" class="bike-chooser__card bike-chooser__card--new ${matchIdx === -1 && (current.marke || current.modell) ? 'is-selected' : ''}" data-bike-idx="new">
            + Neues Fahrrad
          </button>
        </div>
      `;
      container.querySelectorAll('[data-bike-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = btn.dataset.bikeIdx;
          if (idx === 'new') {
            BookingState?.set('bike', {});
          } else {
            const b = bicycles[Number(idx)];
            BookingState?.set('bike', {
              marke:          b.marke || '',
              modell:         b.modell || '',
              farbe:          b.farbe || '',
              rahmennummer:   b.rahmennummer || '',
              leasing:        b.leasing || '',
              leasingNr:      b.leasingNr || '',
              versicherung:   b.versicherung || '',
              versicherungNr: b.versicherungNr || ''
            });
          }
          container.querySelectorAll('.bike-chooser__card').forEach(c => c.classList.remove('is-selected'));
          btn.classList.add('is-selected');

          // Felder ERZWUNGEN überschreiben — prefillFormFromState füllt nur leere
          // Felder, aber hier sind sie schon mit dem vorher gewählten Rad belegt.
          const bike = BookingState?.get('bike') || {};
          document.querySelectorAll('[data-field^="bike."]').forEach(el => {
            if (el.type === 'checkbox' || el.type === 'radio') return;
            const val = BookingState?.get(el.dataset.field);
            el.value = (val == null) ? '' : String(val);
          });
          // Leasing/Versicherung-Checkboxen + Sub-Sections beidseitig synchronisieren
          [['#b-is-leasing', 'leasing', bike.leasing || bike.leasingNr],
           ['#b-is-versichert', 'versicherung', bike.versicherung || bike.versicherungNr]
          ].forEach(([sel, section, on]) => {
            const chk = document.querySelector(sel);
            if (!chk) return;
            const want = !!on;
            if (chk.checked !== want) {
              chk.checked = want;
              if (typeof window.toggleBikeSection === 'function') window.toggleBikeSection(section, want);
            }
          });
        });
      });
    } catch (err) {
      console.warn('[auth] renderBikeChooser:', err.message);
    }
  }

  window.Auth = {
    getToken, setToken, clearToken,
    apiFetch,
    openLoginModal, logout,
    signInWithProvider,
    linkIdentity, setPassword, unlinkIdentity,
    completeOnboarding, getIdentities,
    openOnboardingModal, maybeShowOnboarding,
    openAccountPortal,
    applyProfileToState,
    renderBanner
  };
  // Public: onEnter-Hooks aus flow.js können darauf zugreifen.
  window.renderBikeChooser = renderBikeChooser;
})();
