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
    workshopAddress: el.dataset.address || null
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
  }
  BookingState.set('site', code);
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
