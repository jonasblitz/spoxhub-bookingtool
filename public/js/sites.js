/**
 * Standortwahl (Mehrstandort, #16) — erste Auswahl im Ablauf.
 *
 * Die Standorte kommen serverseitig gerendert als Buttons [data-site] (00-site.ejs).
 * Vorgabe per Link oder Einbettung: ?standort=bremen bzw. window.SPOXHUB_SITE —
 * dann wird die Stadtwahl übersprungen.
 */

function readSites() {
  return Array.from(document.querySelectorAll('[data-site]')).map(el => ({
    code: el.dataset.site,
    name: el.dataset.name,
    onlineBooking: el.dataset.online === '1',
    modes: (el.dataset.modes || '').split(',').filter(Boolean),
    workshopAddress: el.dataset.address || null,
    dayBooking: el.dataset.dayBooking === '1'
  }));
}

function currentSite() {
  const code = BookingState.get('site');
  return readSites().find(s => s.code === code) || null;
}

function showSiteClosed(site) {
  const box = document.getElementById('site-closed');
  if (!box) return;
  const closed = site && !site.onlineBooking;
  box.classList.toggle('hidden', !closed);
  const title = document.getElementById('site-closed-title');
  if (title && closed) title.textContent = `In ${site.name} kannst du noch nicht online buchen.`;
}

function setSite(code) {
  const prev = BookingState.get('site');
  if (prev && prev !== code) {
    // Ort, Adresse und Termin hängen am Standort; Leistungen/Preise setzt catalog.js zurück.
    BookingState.set('locationType', null);
    BookingState.set('address', null);
    BookingState.set('geoResult', null);
    BookingState.set('selectedSlot', null);
    BookingState.set('readyWish', null);
  }
  BookingState.set('site', code);
  // Nur eine Terminart am Standort (z. B. Bremen: nur Werkstatt) → Ort-Frage entfällt.
  const site = readSites().find(s => s.code === code);
  if (site && site.modes.length === 1) {
    BookingState.set('locationType', site.modes[0]);
    if (site.modes[0] === 'werkstatt') {
      BookingState.set('geoResult', { reachable: true, travelTimeMinutes: 0, zone: 0, travelFee: 0 });
      BookingState.set('address', null);
    }
  }
  document.querySelectorAll('[data-site]').forEach(el => {
    el.classList.toggle('active', el.dataset.site === code);
  });
}

function chooseSite(el) {
  const site = readSites().find(s => s.code === el.dataset.site);
  if (!site) return;
  setSite(site.code);
  showSiteClosed(site);
  if (site.onlineBooking && typeof flowAutoAdvance === 'function') flowAutoAdvance();
}

function validateSite() {
  const site = currentSite();
  if (!site) return 'Bitte wähle deine Stadt.';
  if (!site.onlineBooking) return `In ${site.name} kannst du noch nicht online buchen.`;
  return true;
}

/** Nur eine Terminart am Standort → Ort-Screen überspringen. */
function siteHasSingleMode() {
  const site = currentSite();
  return !!site && site.modes.length === 1;
}

/**
 * Werkstatt-Tagestermin: Kunde wählt nur den Abgabetag, keine Uhrzeit, keine Anzahlung,
 * nur Inspektion oder Reparatur (ohne Detailauswahl). Server-Schalter WORKSHOP_DAY_BOOKING.
 */
function isDayBooking() {
  return BookingState.get('locationType') === 'werkstatt' && !!currentSite()?.dayBooking;
}

function repairServiceId() {
  return document.querySelector('[data-screen="site"]')?.dataset.repairService || '';
}

/** Eigene Leistung „Reparatur“ für Tagestermine → im normalen Reparatur-Katalog ausblenden. */
function hiddenRepairServiceId() {
  const el = document.querySelector('[data-screen="site"]');
  return el?.dataset.repairDedicated === '1' ? (el.dataset.repairService || '') : '';
}

/** Problem-Screen: bei Werkstatt-Reparatur ohne Detailauswahl nach dem Problem fragen, freiwillig. */
function applyDayBookingToProblemScreen() {
  const panel = document.querySelector('[data-screen="problem-description"]');
  if (!panel) return;
  const q = panel.querySelector('.screen-panel__question');
  const hint = panel.querySelector('.screen-panel__hint');
  if (q && !q.dataset.default) q.dataset.default = q.textContent;
  if (hint && !hint.dataset.default) hint.dataset.default = hint.innerHTML;
  const repair = isDayBooking() && BookingState.get('serviceType') === 'reparatur';
  if (q) q.textContent = repair ? 'Magst du uns schon sagen, was los ist?' : q.dataset.default;
  if (hint) {
    if (repair) hint.textContent = 'Freiwillig: Beschreib kurz, was nicht funktioniert. Den Rest klären wir in der Werkstatt, den Preis nennen wir dir nach dem Befund.';
    else hint.innerHTML = hint.dataset.default;
  }
}

/** Ort-Screen an den Standort anpassen: nur angebotene Terminarten, richtige Werkstattadresse. */
function applySiteToLocationScreen() {
  const site = currentSite();
  if (!site) return;
  document.querySelectorAll('.location-card[data-location]').forEach(el => {
    el.classList.toggle('hidden', !site.modes.includes(el.dataset.location));
  });
  const addr = document.getElementById('werkstatt-address');
  if (addr) addr.textContent = site.workshopAddress || site.name;
}

// Vorgabe aus Link/Einbettung, vor dem Start von flow.js (wird vorher geladen).
document.addEventListener('DOMContentLoaded', () => {
  const wanted = (new URLSearchParams(window.location.search).get('standort')
    || window.SPOXHUB_SITE || '').trim().toLowerCase();
  const sites = readSites();
  const site = sites.find(s => s.code === wanted);
  if (site && site.onlineBooking) {
    setSite(site.code);
    BookingState.set('siteLocked', true);
  } else if (sites.length === 1) {
    setSite(sites[0].code);
    BookingState.set('siteLocked', true);
  }
});

window.chooseSite = chooseSite;
window.validateSite = validateSite;
window.currentSite = currentSite;
window.applySiteToLocationScreen = applySiteToLocationScreen;
window.siteHasSingleMode = siteHasSingleMode;
window.isDayBooking = isDayBooking;
window.applyDayBookingToProblemScreen = applyDayBookingToProblemScreen;
window.repairServiceId = repairServiceId;
window.hiddenRepairServiceId = hiddenRepairServiceId;
