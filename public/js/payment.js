/**
 * Payment — PayPal Anzahlung (20 €)
 */

let paypalButtonsRendered = false;
let depositPaid = false;

function initPaypalButtons() {
  const container = document.getElementById('paypal-button-container');
  if (!container || paypalButtonsRendered) return;

  // Check if PayPal SDK is loaded
  const paypal = window.paypal_sdk || window.paypal;
  if (!paypal) {
    container.innerHTML = '<p class="text-text-muted text-sm text-center py-4">PayPal wird geladen...</p>';
    return;
  }

  paypalButtonsRendered = true;

  paypal.Buttons({
    style: {
      layout: 'vertical',
      color: 'gold',
      shape: 'rect',
      label: 'pay',
      height: 45
    },

    onInit: (data, actions) => {
      actions.disable();
      window.__paypalActions = actions;
      updateConsentState();
    },

    onClick: (data, actions) => {
      // Save consent to state right before payment
      const agb = document.getElementById('consent-agb')?.checked;
      const privacy = document.getElementById('consent-privacy')?.checked;
      const newsletter = document.getElementById('consent-newsletter')?.checked;
      if (!agb || !privacy) return actions.reject();
      BookingState.set('agbAccepted', !!agb);
      BookingState.set('privacyAccepted', !!privacy);
      BookingState.set('newsletterOptIn', !!newsletter);
      return actions.resolve();
    },

    createOrder: async () => {
      showPaymentState('processing');
      try {
        const res = await fetch(API_BASE + '/api/paypal/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Kundendaten mitschicken → PayPal-Gast-Kartenformular wird vorbefüllt
          // (Vorname/Nachname/PLZ/E-Mail/Handy). reservationId → Server frischt die
          // Slot-Reservierung fürs Bezahlfenster auf (verhindert Ablauf mid-payment).
          body: JSON.stringify({
            customer: (BookingState.get('customer') || {}),
            reservationId: BookingState.get('reservation')?.id || null
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        showPaymentState('buttons');
        startPaypalWatch(data.id);
        return data.id;
      } catch (err) {
        console.error('PayPal create order error:', err);
        reportPaymentAbort('paypal_create_failed', 'payment_failed', { message: err && err.message });
        showPaymentState('error', 'Zahlung konnte nicht initialisiert werden.');
        throw err;
      }
    },

    onApprove: async (data) => {
      // Spinner bleibt durchgehend sichtbar — kein Zwischenstop nach Capture,
      // direkt zur Confirmation. PayPal-Capture + eTermin-Buchung sind aus
      // User-Sicht eine einzige verbindliche Aktion.
      stopPaypalWatch();
      showPaymentState('processing');
      try {
        // Den vollständigen Buchungs-State mitschicken, damit der Server die
        // Buchung DIREKT nach dem Capture anlegen kann — auch wenn dieser Tab
        // gleich darauf stirbt (iOS-Safari-Suspend nach PayPal-App-Rücksprung).
        const res = await fetch(API_BASE + '/api/paypal/capture-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Session-ID mitschicken: Der Server bucht direkt nach dem Capture zu Ende und
          // markiert dabei die Analytics-Session als abgeschlossen. Ohne ID blieb
          // „Completed“ leer, der spätere confirmBooking-Aufruf liefert nur das
          // gecachte Ergebnis (Messung Abschlussquote, Buchung NG 0.1, 2026-10-04).
          body: JSON.stringify({
            orderID: data.orderID,
            state: Object.assign(BookingState.toJSON(), {
              sessionId: typeof window.getAnalyticsSessionId === "function" ? window.getAnalyticsSessionId() : undefined
            })
          })
        });
        const result = await res.json();

        if (!result.success) {
          reportPaymentAbort('paypal_capture_failed', 'payment_failed', { orderId: data.orderID, message: result.error });
          showPaymentState('error', result.error || 'Zahlung fehlgeschlagen.');
          return;
        }

        depositPaid = true;
        BookingState.set('depositPaid', true);
        BookingState.set('payment', {
          method: 'paypal',
          orderId: data.orderID,
          captureId: result.captureId,
          amount: 20,
          status: 'completed'
        });

        // WICHTIG: `result.success` bestätigt nur die ZAHLUNG (Capture), nicht die
        // Buchung. Der Server bucht direkt nach dem Capture zu Ende — meldet er
        // dabei einen definitiven Fehlschlag (z.B. Slot war nach der Anzahlung weg,
        // Anzahlung bereits erstattet), NICHT den Erfolgs-Screen zeigen, sondern
        // die ehrliche Meldung. `result.booking` ist der finalize-Body.
        const serverBooking = result.booking;
        if (serverBooking && serverBooking.success === false) {
          showPaymentState('booking-error', serverBooking.error || 'Dein Termin konnte leider nicht bestätigt werden.');
          return;
        }

        // Hat der Server bereits gebucht (Normalfall)? Dann direkt weiter — kein
        // zweiter Buchungs-Call nötig. confirmBooking bleibt trotzdem idempotent
        // (gleiche orderId → gecachtes Ergebnis), daher ist der Fallback-Pfad
        // unten sicher, falls die Server-Buchung mal nicht durchlief.
        try {
          await window.confirmBooking();
          // Success path: confirmBooking leitet zur Danke-Seite weiter.
        } catch (err) {
          console.error('Booking after PayPal failed:', err);
          showPaymentState('booking-error', err.message || 'Buchung fehlgeschlagen.');
        }
      } catch (err) {
        console.error('PayPal capture error:', err);
        reportPaymentAbort('paypal_capture_failed', 'payment_failed', { orderId: data.orderID, message: err && err.message });
        showPaymentState('error', 'Zahlung konnte nicht abgeschlossen werden.');
      }
    },

    onCancel: (data) => {
      const orderId = (data && data.orderID) || (paypalWatch && paypalWatch.orderId);
      stopPaypalWatch();
      reportPaymentAbort('paypal_cancel', 'user_cancelled', { orderId });
      showPaymentState('buttons');
    },

    onError: (err) => {
      console.error('PayPal error:', err);
      const orderId = paypalWatch && paypalWatch.orderId;
      stopPaypalWatch();
      reportPaymentAbort('paypal_error', 'payment_failed', { orderId, message: (err && err.message) || String(err) });
      showPaymentState('error', 'Ein Fehler ist aufgetreten. Bitte versuche es erneut.');
    }
  }).render('#paypal-button-container');
}

// ─── PayPal-Abbrüche erfassen (#22) ─────────────────────────────────────────
// Ohne das hier erfuhr der Server nie, warum nach /create-order kein
// /capture-order kam: abgebrochen, PayPal-Fehler oder PayPal-Fenster nie
// zurückgekehrt (18.12.2026: iPhone/Firefox, Kunde kam nicht zurück).
// Fail-soft: Meldung geht per keepalive raus, Fehler werden geschluckt.
function reportPaymentAbort(step, reason, extra) {
  try {
    if (typeof window.getAnalyticsSessionId !== 'function') return;
    fetch(API_BASE + '/api/analytics/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        sessionId: window.getAnalyticsSessionId(),
        reason,
        step,
        detail: Object.assign({ userAgent: navigator.userAgent }, extra || {})
      })
    }).catch(() => { /* fail-soft */ });
  } catch (_) { /* fail-soft */ }
}

// Wächter zwischen create-order und onApprove/onCancel/onError. Kehrt der
// Kunde in diesen Tab zurück (visibilitychange) und PayPal meldet sich kurz
// danach nicht, ist das Fenster nicht sauber zurückgekommen → Hinweis zeigen
// und melden. Fallback nach 10 Min. für Desktop-Popups, bei denen dieser Tab
// sichtbar bleibt.
const PAYPAL_RETURN_GRACE_MS = 4000;
const PAYPAL_NO_RETURN_FALLBACK_MS = 10 * 60 * 1000;
let paypalWatch = null;

function startPaypalWatch(orderId) {
  stopPaypalWatch();
  const watch = { orderId, startedAt: Date.now(), reported: false, timers: [] };
  const flag = (how) => {
    if (paypalWatch !== watch || watch.reported) return;
    watch.reported = true;
    showPaypalReturnHint(true);
    reportPaymentAbort('paypal_no_return', 'payment_failed', {
      orderId, message: `${how} nach ${Math.round((Date.now() - watch.startedAt) / 1000)} s`
    });
  };
  watch.onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - watch.startedAt < PAYPAL_RETURN_GRACE_MS) return;
    watch.timers.push(setTimeout(() => flag('Tab wieder sichtbar'), PAYPAL_RETURN_GRACE_MS));
  };
  document.addEventListener('visibilitychange', watch.onVisible);
  watch.timers.push(setTimeout(() => flag('Zeitüberschreitung'), PAYPAL_NO_RETURN_FALLBACK_MS));
  paypalWatch = watch;
  showPaypalReturnHint(false);
}

function stopPaypalWatch() {
  if (!paypalWatch) return;
  paypalWatch.timers.forEach(clearTimeout);
  document.removeEventListener('visibilitychange', paypalWatch.onVisible);
  paypalWatch = null;
  showPaypalReturnHint(false);
}

function showPaypalReturnHint(show) {
  const container = document.getElementById('paypal-button-container');
  let hint = document.getElementById('paypal-return-hint');
  if (!hint && show && container && container.parentNode) {
    hint = document.createElement('p');
    hint.id = 'paypal-return-hint';
    hint.className = 'text-text-muted text-sm mt-3';
    hint.setAttribute('role', 'status');
    hint.textContent = 'Die Zahlung ist noch nicht abgeschlossen, es wurde nichts abgebucht. '
      + 'Falls sich PayPal nicht geöffnet hat oder du nicht hierher zurückgekommen bist: '
      + 'Tippe bitte erneut auf den PayPal-Button oder öffne die Buchung in Safari oder Chrome.';
    container.parentNode.insertBefore(hint, container.nextSibling);
  }
  if (hint) hint.style.display = show ? '' : 'none';
}

function showPaymentState(state, errorMsg) {
  // Vereinfachter State-Manager: nur 4 States.
  // 'success' und 'booking' wurden entfernt — Spinner bleibt durchgehend bis
  // flow zur Confirmation-Seite wechselt.
  const buttons      = document.getElementById('paypal-button-container');
  const processing   = document.getElementById('payment-processing');
  const error        = document.getElementById('payment-error');
  const bookingError = document.getElementById('payment-booking-error');

  [buttons, processing, error, bookingError].forEach(el => {
    if (el) el.classList.add('hidden');
  });

  switch (state) {
    case 'buttons':
      if (buttons) buttons.classList.remove('hidden');
      break;
    case 'processing':
      if (processing) processing.classList.remove('hidden');
      break;
    case 'error':
      if (error) {
        error.classList.remove('hidden');
        const msg = document.getElementById('payment-error-msg');
        if (msg) msg.textContent = errorMsg || 'Zahlung fehlgeschlagen.';
      }
      if (buttons) buttons.classList.remove('hidden');
      break;
    case 'booking-error':
      // Payment war erfolgreich, eTermin-Buchung schlug fehl → Retry-Button
      if (bookingError) {
        bookingError.classList.remove('hidden');
        const msg = document.getElementById('payment-booking-error-msg');
        if (msg) msg.textContent = errorMsg || 'Buchung fehlgeschlagen.';
      }
      break;
  }
}

// Consent state (AGB + Datenschutz + Newsletter) — gates PayPal buttons
function updateConsentState() {
  const agb = document.getElementById('consent-agb');
  const privacy = document.getElementById('consent-privacy');
  const newsletter = document.getElementById('consent-newsletter');
  const feedback = document.getElementById('consent-feedback');
  if (agb) BookingState.set('agbAccepted', !!agb.checked);
  if (privacy) BookingState.set('privacyAccepted', !!privacy.checked);
  if (newsletter) BookingState.set('newsletterOptIn', !!newsletter.checked);
  if (feedback) BookingState.set('feedbackOptIn', !!feedback.checked);

  const ready = !!(agb?.checked && privacy?.checked);
  if (window.__paypalActions) {
    try {
      ready ? window.__paypalActions.enable() : window.__paypalActions.disable();
    } catch (e) { /* ignore */ }
  }
  setPaymentGateVisual(ready);
}
window.updateConsentState = updateConsentState;

// Visuelles Gate: graut die Bezahl-Buttons aus (sichtbar + nicht klickbar) und
// zeigt einen Hinweis, solange AGB/Datenschutz nicht bestätigt sind. Der Button
// ist ohnehin funktional per actions.disable() gesperrt — ohne dieses visuelle
// Feedback wirkt der Klick aber wie ein toter Button (häufige Verwirrung).
function setPaymentGateVisual(ready) {
  const container = document.getElementById('paypal-button-container');
  if (container) {
    container.style.transition = 'opacity .15s ease';
    container.style.opacity = ready ? '' : '0.45';
    container.style.pointerEvents = ready ? '' : 'none';
  }
  let hint = document.getElementById('consent-hint');
  if (!hint && container && container.parentNode) {
    hint = document.createElement('p');
    hint.id = 'consent-hint';
    hint.className = 'text-state-danger text-xs mb-2';
    hint.textContent = 'Bitte akzeptiere AGB und Datenschutz, um fortzufahren.';
    container.parentNode.insertBefore(hint, container);
  }
  if (hint) hint.style.display = ready ? 'none' : '';
}

// ─── Voucher / Gutscheincode (interne Tests) ───────────────────────────────
function toggleVoucherInput() {
  const wrap = document.getElementById('voucher-input-wrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden');
  if (!wrap.classList.contains('hidden')) {
    setTimeout(() => document.getElementById('voucher-code')?.focus(), 50);
  }
}
window.toggleVoucherInput = toggleVoucherInput;

function showVoucherError(msg) {
  const el = document.getElementById('voucher-error');
  if (!el) return;
  el.style.color = '';                      // zurück auf Default (rot), falls vorher grün
  el.classList.add('text-state-danger');
  if (msg) {
    el.textContent = msg;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

// Grüner Erfolgshinweis, wenn ein Rabatt-Gutschein angewendet wurde.
function showVoucherApplied(msg) {
  const el = document.getElementById('voucher-error');
  if (el) {
    el.textContent = '✓ ' + msg;
    el.classList.remove('hidden', 'text-state-danger');
    el.style.color = '#2e9d54';
  }
  const btn = document.getElementById('voucher-redeem');
  const input = document.getElementById('voucher-code');
  if (btn) { btn.disabled = true; btn.textContent = 'Angewendet ✓'; }
  if (input) input.disabled = true;
}

async function redeemVoucherFromInput() {
  const codeEl = document.getElementById('voucher-code');
  const code = (codeEl?.value || '').trim();
  showVoucherError(null);

  if (!code) {
    showVoucherError('Bitte Code eingeben.');
    return;
  }

  showPaymentState('processing');
  let data;
  try {
    const res = await fetch(API_BASE + '/api/voucher/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    });
    data = await res.json();
    if (!res.ok || !data.valid) {
      showPaymentState('buttons');
      showVoucherError(data.error || 'Gutscheincode ungültig.');
      return;
    }
  } catch (err) {
    console.error('Voucher redeem error:', err);
    showPaymentState('buttons');
    showVoucherError('Code konnte nicht geprüft werden. Bitte erneut versuchen.');
    return;
  }

  // ─── Rabatt-Gutschein (z. B. HERBSTBLITZ26) ──────────────────────────────
  // Reduziert den Rechnungsbetrag; die Zahlung (PayPal, 20 € Anzahlung) läuft
  // GANZ NORMAL weiter. Gilt nur, wenn die Bedingung erfüllt ist (Inspektion).
  if (data.type === 'discount') {
    const needsBereich = data.requiresBereich;
    const eligible = !needsBereich
      || (BookingState.get('selectedServices') || []).some(s => s.bereich === needsBereich);
    if (!eligible) {
      showPaymentState('buttons');
      showVoucherError('Dieser Gutschein gilt nur für Inspektionen.');
      return;
    }
    BookingState.set('voucherDiscount', {
      code: data.code, amount: data.amount, eterminId: data.eterminId, requiresBereich: needsBereich
    });
    // Preis neu berechnen (Server zieht den Rabatt) + Übersicht/Sidebar aktualisieren
    if (typeof window.recalculatePricing === 'function') await window.recalculatePricing();
    if (typeof updatePriceSummary === 'function') updatePriceSummary();
    showPaymentState('buttons');
    showVoucherApplied('Gutschein ' + data.code + ' angewendet: −20 €');
    return;
  }

  // ─── Test-/Comp-Code: umgeht die Zahlung (interne Buchung) — Consent nötig ─
  const agb = document.getElementById('consent-agb')?.checked;
  const privacy = document.getElementById('consent-privacy')?.checked;
  if (!agb || !privacy) {
    showPaymentState('buttons');
    showVoucherError('Bitte AGB und Datenschutz akzeptieren.');
    return;
  }
  const newsletter = document.getElementById('consent-newsletter')?.checked;
  const feedback = document.getElementById('consent-feedback')?.checked;
  BookingState.set('agbAccepted', true);
  BookingState.set('privacyAccepted', true);
  BookingState.set('newsletterOptIn', !!newsletter);
  BookingState.set('feedbackOptIn', !!feedback);

  depositPaid = true;
  BookingState.set('depositPaid', true);
  BookingState.set('payment', {
    method: 'voucher',
    code: data.code,
    amount: data.amount || 20,
    status: 'completed'
  });
  try {
    await window.confirmBooking();
  } catch (err) {
    console.error('Booking after voucher failed:', err);
    showPaymentState('booking-error', err.message || 'Buchung fehlgeschlagen.');
  }
}
window.redeemVoucherFromInput = redeemVoucherFromInput;

// ─── Werkstatt-Tagestermin: keine Anzahlung ─────────────────────────────────

/** Bezahl-Screen umschalten: Tagestermin = kein PayPal, kein Gutschein, direkt buchen. */
function applyDepositMode() {
  const panel = document.querySelector('[data-screen="payment"]');
  if (!panel) return;
  const noDeposit = !!window.isDayBooking?.();
  const q = panel.querySelector('.screen-panel__question');
  const hint = panel.querySelector('.screen-panel__hint');
  if (q && !q.dataset.default) q.dataset.default = q.textContent;
  if (hint && !hint.dataset.default) hint.dataset.default = hint.textContent;
  if (q) q.textContent = noDeposit ? 'Termin verbindlich buchen' : q.dataset.default;
  if (hint) hint.textContent = noDeposit
    ? 'Keine Anzahlung nötig. Du bezahlst erst, wenn dein Rad fertig ist.'
    : hint.dataset.default;
  document.getElementById('paypal-button-container')?.classList.toggle('hidden', noDeposit);
  document.getElementById('voucher-block')?.classList.toggle('hidden', noDeposit);
  document.getElementById('no-deposit-block')?.classList.toggle('hidden', !noDeposit);
  document.getElementById('deposit-row')?.classList.toggle('hidden', noDeposit);
}
window.applyDepositMode = applyDepositMode;

async function bookWithoutDeposit() {
  updateConsentState();
  if (!BookingState.get('agbAccepted') || !BookingState.get('privacyAccepted')) {
    showPaymentState('booking-error', 'Bitte bestätige AGB und Datenschutz.');
    return;
  }
  const btn = document.getElementById('btn-book-no-deposit');
  if (btn) btn.disabled = true;
  BookingState.set('payment', null);
  showPaymentState('processing');
  try {
    await window.confirmBooking();
  } catch (err) {
    console.error('Booking without deposit failed:', err);
    showPaymentState('booking-error', err.message || 'Buchung fehlgeschlagen.');
    if (btn) btn.disabled = false;
  }
}
window.bookWithoutDeposit = bookWithoutDeposit;

// Exposed for flow.js onEnter hook
function onEnterPayment() {
  // Render price summary on this screen too
  if (typeof updatePriceSummary === 'function') updatePriceSummary();
  applyDepositMode();

  // Restore consent checkboxes from state
  const agb = document.getElementById('consent-agb');
  const privacy = document.getElementById('consent-privacy');
  const newsletter = document.getElementById('consent-newsletter');
  const feedback = document.getElementById('consent-feedback');
  if (agb) agb.checked = !!BookingState.get('agbAccepted');
  if (privacy) privacy.checked = !!BookingState.get('privacyAccepted');
  if (newsletter) {
    const nl = BookingState.get('newsletterOptIn');
    newsletter.checked = nl !== false; // default true
  }
  if (feedback) {
    const fb = BookingState.get('feedbackOptIn');
    feedback.checked = fb !== false; // default true
  }

  // Account-Anlage-Checkbox: verstecken wenn bereits eingeloggt
  const createAccountRow = document.querySelector('[data-create-account-row]');
  if (createAccountRow) {
    const loggedIn = !!(window.Auth && window.Auth.getToken && window.Auth.getToken());
    createAccountRow.style.display = loggedIn ? 'none' : '';
  }

  // Edge-Case: Page-Reload nachdem die Buchung abgeschlossen wurde.
  // Mit dem aktuellen state.js-Verhalten ("clear on every load") sehr selten,
  // aber wenn doch — z.B. forced restore — direkt zur Confirmation springen.
  // Den expliziten Confirm-Button gibt es nicht mehr.
  // NUR springen, wenn der Server die Buchung wirklich BESTÄTIGT hat — nicht
  // schon wenn bloß die Anzahlung kassiert wurde. Sonst zeigt ein Reload nach
  // einem fehlgeschlagenen Abschluss fälschlich den Erfolgs-Screen (B3).
  if (BookingState.get('bookingConfirmed') === true) {
    depositPaid = true;
    if (typeof flowNext === 'function') flowNext({ skipValidation: true });
    return;
  }
  // Allow a moment for PayPal SDK to load, then sync consent state
  setTimeout(() => {
    initPaypalButtons();
    updateConsentState();
  }, 400);

  // Lead-Capture: Teil-Lead erfassen, sobald der Zahlungs-Screen erreicht ist
  // (Kundendaten stehen hier schon im State). Dient als Rückruf-/Erinnerungs-
  // Lead bei Abbruch UND als Checkout-Diagnose. Fail-soft, verzögert, damit die
  // Diagnose erst nach dem Rendern läuft.
  setTimeout(sendCheckoutLead, 900);
}

// Sammelt Umgebungs-/Diagnosedaten zum Checkout (ohne die Seite zu scrollen).
// Hilft, seltene, nicht reproduzierbare Probleme wie "AGB-Checkbox nicht
// anklickbar" zu ergründen (Browser-Extension, Forced-Colors, Overlay …).
function collectCheckoutDiagnostics() {
  const mm = q => { try { return window.matchMedia(q).matches; } catch (e) { return null; } };
  const d = {
    userAgent: navigator.userAgent,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    screen: `${screen.width}x${screen.height}`,
    lang: navigator.language,
    forcedColors: mm('(forced-colors: active)'),
    prefersContrast: mm('(prefers-contrast: more)'),
    reducedMotion: mm('(prefers-reduced-motion: reduce)'),
    touch: (navigator.maxTouchPoints || 0) > 0
  };
  // AGB-Checkbox-Zustand + Overlay-Check (nur wenn sie gerade im Viewport ist —
  // NICHT scrollen, um den Kunden nicht zu stören).
  try {
    const agb = document.getElementById('consent-agb');
    if (agb) {
      const cs = getComputedStyle(agb);
      d.agbStyle = `pe:${cs.pointerEvents};vis:${cs.visibility};op:${cs.opacity};app:${cs.appearance || cs.webkitAppearance}`;
      d.agbChecked = agb.checked;
      d.agbDisabled = agb.disabled;
      const r = agb.getBoundingClientRect();
      const inView = r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= (window.innerHeight || 0);
      if (inView) {
        const top = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
        const label = agb.closest('label');
        d.agbClickable = !!(top && (top === agb || (label && label.contains(top))));
        d.agbTopEl = top ? (top.tagName
          + (top.id ? '#' + top.id : '')
          + (top.className && typeof top.className === 'string' ? '.' + top.className.trim().split(/\s+/).slice(0, 3).join('.') : '')) : null;
      } else {
        d.agbClickable = 'offscreen-at-capture';
      }
    }
  } catch (e) { d.agbErr = e.message; }
  return d;
}

function sendCheckoutLead() {
  try {
    const sid = (typeof window.getAnalyticsSessionId === 'function') ? window.getAnalyticsSessionId() : null;
    if (!sid) return;
    fetch(API_BASE + '/api/booking/lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        state: BookingState.toJSON(),
        diagnostics: collectCheckoutDiagnostics()
      }),
      keepalive: true
    }).catch(() => {});
  } catch (e) { /* fail-soft */ }
}
