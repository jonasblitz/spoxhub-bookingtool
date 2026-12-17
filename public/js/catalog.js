/**
 * Catalog — Integration mit Flow (eine Frage pro Screen).
 * Rendert Inspektions-Auswahl, Reparatur-Akkordeon und reagiert auf Flow-Hooks.
 */

let catalogData = null;

// Bereiche, die zum Inspektions-Flow gehören (statt ins Reparatur-Akkordeon).
// „Erstinspektion" ist eine eigene Airtable-Kategorie, wird aber als
// Inspektions-Option angeboten (mit < 300 km-Bestätigung).
const INSPEKTION_BEREICH_IDS = ['inspektion', 'erstinspektion'];

// Alle Inspektions-Optionen (über beide Bereiche), reguläre Inspektion zuerst.
function inspektionOptions() {
  if (!catalogData) return [];
  const out = [];
  for (const id of INSPEKTION_BEREICH_IDS) {
    const b = catalogData.bereiche.find(x => x.id === id);
    if (b) for (const l of b.leistungen) out.push({ ...l, isErstinspektion: id === 'erstinspektion' });
  }
  return out;
}
// Für flow.js (Screen nur zeigen, wenn es echt eine Wahl gibt).
function inspektionOptionCount() { return inspektionOptions().length; }

// ═══════════════════════════════════════════
// Flow-Choice-Handler (auto-advance)
// ═══════════════════════════════════════════

async function chooseServiceType(type) {
  // Sonderfall „Aufbau": nur in der Werkstatt möglich.
  if (type === 'aufbau' && BookingState.get('locationType') !== 'werkstatt') {
    // Modal öffnen — die eigentliche Auswahl erfolgt erst nach Bestätigung.
    openAufbauModal();
    return;
  }

  BookingState.set('serviceType', type);

  // Wechsel der Art im Tagesmodus: alte Auswahl verwerfen (nur eine Art je Termin).
  if (window.isDayBooking?.()) {
    BookingState.set('selectedServices', []);
    BookingState.set('pricing', null);
  }

  if (type === 'inspektion') {
    // Reset repair-related flags
    BookingState.set('knowWhat', null);
    BookingState.set('needMore', null);
    BookingState.set('erstinspektionConfirmed', false);

    if (!catalogData) await loadCatalog();
    const options = inspektionOptions();
    if (options.length === 1) {
      // Nur eine Option → automatisch wählen (der Auswahl-Screen wird übersprungen).
      selectInspektionLeistung(options[0]);
    }
    // Bei mehreren Optionen: KEINE Vorauswahl — der 'inspektion-select'-Screen
    // lässt den Kunden wählen (inkl. < 300 km-Bestätigung bei Erstinspektion).
  } else if (type === 'aufbau') {
    // Repair-Flags zurücksetzen — der Reparatur-Catalog wird übersprungen
    BookingState.set('inspektionAddRepair', null);
    BookingState.set('knowWhat', null);
    BookingState.set('needMore', null);

    // Aufbau-Leistung automatisch in selectedServices pushen
    if (!catalogData) await loadCatalog();
    const aufbau = findAufbauLeistung(catalogData);
    if (aufbau) {
      const services = (BookingState.get('selectedServices') || [])
        .filter(s => s.bereich !== 'Aufbau');
      services.push({
        id: aufbau.id,
        name: aufbau.name,
        bereich: 'Aufbau',
        price: aufbau.price,
        duration: aufbau.duration,
        eterminId: aufbau.eterminId || null
      });
      BookingState.set('selectedServices', services);
      recalculatePricing();
    } else {
      // Fail-loud: Aufbau-Leistung fehlt im Katalog — Werkstatt muss das prüfen
      console.error('[catalog] Aufbau-Leistung nicht im Catalog gefunden!');
      if (typeof flowFlashError === 'function') {
        flowFlashError('Aufbau-Leistung aktuell nicht verfügbar. Bitte ruf uns an.');
      }
      return;
    }
  } else if (window.isDayBooking?.()) {
    // Werkstatt-Tagestermin: Reparatur ohne Detailauswahl. Gebucht wird eine feste
    // Leistung (Standard „Fehlersuche Rad“), den Rest beschreibt der Kunde im Freitext.
    BookingState.set('inspektionAddRepair', null);
    if (!catalogData) await loadCatalog();
    const id = window.repairServiceId?.();
    let repair = null;
    for (const b of (catalogData?.bereiche || [])) {
      const m = b.leistungen?.find(l => l.id === id);
      if (m) { repair = { ...m, bereich: b.name }; break; }
    }
    if (!repair) {
      console.error('[catalog] Werkstatt-Reparaturleistung nicht im Katalog:', id);
      if (typeof flowFlashError === 'function') flowFlashError('Reparatur aktuell nicht buchbar. Bitte ruf uns an.');
      return;
    }
    BookingState.set('selectedServices', [{
      id: repair.id,
      name: repair.name,
      bereich: repair.bereich,
      price: repair.price,
      duration: repair.duration,
      eterminId: repair.eterminId || null
    }]);
    recalculatePricing();
  } else {
    BookingState.set('inspektionAddRepair', null);
  }

  if (typeof flowAutoAdvance === 'function') flowAutoAdvance();
}

/** Werkstatt-Tagestermin: nur Inspektion oder Reparatur anbieten (kein Aufbau). */
function applyDayBookingToServiceScreen() {
  const day = !!window.isDayBooking?.();
  document.querySelectorAll('[data-service-type="aufbau"]').forEach(el => el.classList.toggle('hidden', day));
}
window.applyDayBookingToServiceScreen = applyDayBookingToServiceScreen;

/**
 * Sucht im Catalog die Aufbau-Leistung. Match-Strategie (in dieser Reihenfolge):
 *   1. eTermin-ID 599434 (eindeutiger Hartcode, falls Leistung umbenannt wird)
 *   2. Bereich mit id='aufbau' oder Name startet mit „Aufbau"
 *   3. Beliebige Leistung deren Name mit „Aufbau" beginnt
 * Liefert die erste passende Leistung oder null.
 */
const AUFBAU_ETERMIN_ID = 599434;

function findAufbauLeistung(catalog) {
  if (!catalog?.bereiche) return null;

  // 1. eTermin-ID Match (am robustesten)
  for (const b of catalog.bereiche) {
    const m = b.leistungen?.find(l => Number(l.eterminId) === AUFBAU_ETERMIN_ID);
    if (m) return m;
  }

  // 2. Eigene Aufbau-Kategorie
  const bereich = catalog.bereiche.find(b =>
    b.id === 'aufbau' || /^aufbau/i.test(b.name || '')
  );
  if (bereich?.leistungen?.[0]) return bereich.leistungen[0];

  // 3. Leistungs-Name beginnt mit „Aufbau"
  for (const b of catalog.bereiche) {
    const m = b.leistungen?.find(l => /^aufbau/i.test(l.name || ''));
    if (m) return m;
  }

  return null;
}

// ─── Aufbau-Modal: Werkstatt-only-Hinweis ─────────────────────────────────
function openAufbauModal() {
  document.getElementById('aufbau-location-modal')?.classList.remove('hidden');
}
function closeAufbauModal() {
  document.getElementById('aufbau-location-modal')?.classList.add('hidden');
}
window.openAufbauModal = openAufbauModal;
window.closeAufbauModal = closeAufbauModal;

async function confirmAufbauSwitchToWerkstatt() {
  // Standort + alle adress-bezogenen Daten zurücksetzen
  BookingState.set('locationType', 'werkstatt');
  BookingState.set('address', null);
  BookingState.set('addressFields', null);
  BookingState.set('addressNotes', '');
  BookingState.set('geoResult', null);
  closeAufbauModal();
  // Jetzt regulär „aufbau" wählen — dieser Aufruf läuft jetzt durch (locationType=werkstatt)
  await chooseServiceType('aufbau');
}
window.confirmAufbauSwitchToWerkstatt = confirmAufbauSwitchToWerkstatt;

function chooseInspektionAdditional(yes) {
  BookingState.set('inspektionAddRepair', yes);
  if (!yes) {
    // Reset repair state when user toggles back to "no"
    BookingState.set('knowWhat', null);
    BookingState.set('needMore', null);
    // Bereits im Reparatur-Katalog gewählte Positionen entfernen — nur die
    // Inspektion behalten (sonst blieben abgewählte Reparaturen im Warenkorb).
    const kept = (BookingState.get('selectedServices') || []).filter(s => s.bereich === 'Inspektion');
    BookingState.set('selectedServices', kept);
  }
  // Visuelles Feedback: Button als "selected" markieren / wieder freigeben
  const btn = document.getElementById('btn-inspektion-add-yes');
  if (btn) btn.classList.toggle('selected', !!yes);
}

/**
 * "Ja, zusätzlich reparieren": TOGGLE. Erster Klick → auswählen + zum
 * Reparatur-Catalog springen. Erneuter Klick (bereits aktiv) → wieder
 * ABWÄHLEN und auf diesem Screen bleiben (Kunde kann dann per "Weiter" ohne
 * Reparatur fortfahren). Der "Weiter"-Button ist der Nein-/Default-Pfad.
 */
function chooseInspektionAdditionalAndAdvance() {
  if (BookingState.get('inspektionAddRepair') === true) {
    chooseInspektionAdditional(false); // abwählen, nicht weiterspringen
    return;
  }
  chooseInspektionAdditional(true);
  if (typeof flowNext === 'function') flowNext();
}
window.chooseInspektionAdditionalAndAdvance = chooseInspektionAdditionalAndAdvance;

function chooseKnowWhat(yes) {
  BookingState.set('knowWhat', yes);
  if (typeof flowAutoAdvance === 'function') flowAutoAdvance();
}

function chooseNeedMore(yes) {
  BookingState.set('needMore', yes);
  if (yes) {
    // Back to catalog — use flowBack so history is preserved? Actually we want to GO to repair-catalog.
    // Since repair-catalog comes before repair-more in the flow, "Yes" means: reset needMore and go back.
    setTimeout(() => {
      BookingState.set('needMore', null);
      flowBack();
    }, 220);
  } else {
    if (typeof flowAutoAdvance === 'function') flowAutoAdvance();
  }
}

// ═══════════════════════════════════════════
// Rendering
// ═══════════════════════════════════════════

function renderInspektionOptions() {
  if (!catalogData) return;
  const container = document.getElementById('inspektion-options');
  if (!container) return;

  const options = inspektionOptions();
  if (!options.length) return;
  const selected = (BookingState.get('selectedServices') || []).find(s => s.bereich === 'Inspektion');

  container.innerHTML = options.map(l => {
    const descHtml = l.description ? `<div class="svc-card__tooltip">${l.description}</div>` : '';
    const isSel = selected && selected.id === l.id;
    return `<div class="svc-card${isSel ? ' selected' : ''}" data-leistung="${l.id}" data-erst="${l.isErstinspektion ? '1' : '0'}" onclick="pickInspektion('${l.id}')">
      <div class="svc-card__header">
        <span class="svc-card__name">${l.name}</span>
        <span class="svc-card__price">${pricePrefix(l)}${formatLeistungPrice(l.priceWork ?? l.price)} €</span>
      </div>
      <div class="svc-card__meta">${l.duration} Minuten${l.materialkosten ? ` · zzgl. ca. ${formatLeistungPrice(l.materialkosten)} € Material` : ''}</div>
      ${descHtml}
    </div>`;
  }).join('');

  syncErstConfirmUI(!!(selected && selected.isErstinspektion));
}

// Legt die Inspektions-Leistung als Auswahl fest (ersetzt eine vorherige Inspektion).
function selectInspektionLeistung(opt) {
  const services = (BookingState.get('selectedServices') || []).filter(s => s.bereich !== 'Inspektion');
  services.push({
    id: opt.id,
    name: opt.name,
    bereich: 'Inspektion',
    price: opt.price,
    duration: opt.duration,
    isMinimumPrice: !!opt.isMinimumPrice,
    isMaximumPrice: !!opt.isMaximumPrice,
    eterminId: opt.eterminId || null,
    isErstinspektion: !!opt.isErstinspektion
  });
  BookingState.set('selectedServices', services);
  recalculatePricing();
}

function pickInspektion(leistungId) {
  const opt = inspektionOptions().find(l => l.id === leistungId);
  if (!opt) return;

  selectInspektionLeistung(opt);

  document.querySelectorAll('#inspektion-options .svc-card').forEach(card => {
    card.classList.toggle('selected', card.dataset.leistung === leistungId);
  });

  if (opt.isErstinspektion) {
    // Erstinspektion: erst < 300 km bestätigen, dann weiter.
    syncErstConfirmUI(true);
    if (!BookingState.get('erstinspektionConfirmed')) return; // kein Auto-Advance ohne Bestätigung
  } else {
    BookingState.set('erstinspektionConfirmed', false);
    syncErstConfirmUI(false);
  }

  if (typeof flowAutoAdvance === 'function') flowAutoAdvance();
}

// Blendet die < 300 km-Bestätigungsbox ein/aus und synchronisiert die Checkbox.
function syncErstConfirmUI(show) {
  const box = document.getElementById('erst-confirm');
  if (!box) return;
  box.hidden = !show;
  const cb = document.getElementById('erst-confirm-cb');
  if (cb) cb.checked = !!BookingState.get('erstinspektionConfirmed');
}

// Checkbox-Handler: State setzen; bei Häkchen direkt weiter.
function onErstConfirmChange(checked) {
  BookingState.set('erstinspektionConfirmed', !!checked);
  if (checked && typeof flowAutoAdvance === 'function') flowAutoAdvance();
}

function renderAccordion() {
  const container = document.getElementById('repair-accordion');
  if (!container || !catalogData) return;

  // Die Pauschale „Reparatur“ für Werkstatt-Tagestermine gehört nicht in die Detailauswahl.
  const hiddenId = window.hiddenRepairServiceId?.() || '';
  const repairBereiche = catalogData.bereiche
    .filter(b => !INSPEKTION_BEREICH_IDS.includes(b.id))
    .map(b => (hiddenId ? { ...b, leistungen: b.leistungen.filter(l => l.id !== hiddenId) } : b))
    .filter(b => b.leistungen.length > 0);
  const selectedServices = BookingState.get('selectedServices') || [];

  container.innerHTML = repairBereiche.map(b => {
    const leistungenHtml = b.leistungen.map(l => {
      const selectedItem = selectedServices.find(s => s.id === l.id);
      const isSelected = !!selectedItem;
      const qty = selectedItem?.quantity || 0;
      const maxQty = l.maxQuantity || 1;
      const hasQtyChoice = maxQty > 1;
      // Card zeigt nur Arbeitskosten — Material extra in der Meta
      const previewQty = Math.max(1, qty);
      const workPrice = calcLineWork(l, previewQty);
      const displayPrice = formatLeistungPrice(workPrice);
      const totalMaterial = (l.priceMaterial || 0) * previewQty;
      const materialHint = totalMaterial > 0
        ? ` · zzgl. ca. ${formatLeistungPrice(totalMaterial)} € Material`
        : '';
      const descHtml = l.description
        ? `<div class="svc-card__tooltip">${l.description}</div>`
        : '';

      // For services with maxQuantity > 1: always visible stepper, card-click does NOT toggle
      // For services with maxQuantity = 1: card is clickable to toggle
      const stepperHtml = hasQtyChoice ? `
        <div class="qty-stepper" onclick="event.stopPropagation()">
          <span class="qty-stepper__label">Anzahl:</span>
          <button type="button" class="qty-stepper__btn" onclick="changeQty('${l.id}', -1)" ${qty <= 0 ? 'disabled' : ''} aria-label="Weniger">−</button>
          <span class="qty-stepper__value">${qty}</span>
          <button type="button" class="qty-stepper__btn" onclick="changeQty('${l.id}', 1)" ${qty >= maxQty ? 'disabled' : ''} aria-label="Mehr">+</button>
          <span class="qty-stepper__max">von ${maxQty}</span>
        </div>` : '';

      const cardOnClick = hasQtyChoice ? '' : `onclick="toggleLeistung('${l.id}')"`;

      return `<div class="svc-card ${isSelected ? 'selected' : ''} ${hasQtyChoice ? 'svc-card--with-qty' : ''}"
                   data-leistung="${l.id}" data-max-qty="${maxQty}"
                   ${cardOnClick}>
        <div class="svc-card__header">
          <span class="svc-card__name">${l.name}</span>
          <span class="svc-card__price">${pricePrefix(l)}${displayPrice} €</span>
        </div>
        <div class="svc-card__meta">${l.duration} Minuten${materialHint}</div>
        ${descHtml}
        ${stepperHtml}
      </div>`;
    }).join('');

    return `<div class="accordion-item">
      <button type="button" class="accordion-header"
              onclick="toggleAccordion(this)">
        <span>${b.name}</span>
        <svg class="accordion-chevron" xmlns="http://www.w3.org/2000/svg" width="20" height="20"
             viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
             stroke-linecap="round" stroke-linejoin="round">
          <polyline points="9 18 15 12 9 6"/>
        </svg>
      </button>
      <div class="accordion-body hidden">
        <div class="grid grid-cols-1 gap-3">
          ${leistungenHtml}
        </div>
      </div>
    </div>`;
  }).join('');

  updateRepairNextButton();
}

function toggleAccordion(header) {
  const isOpen = header.classList.contains('open');

  // Alle anderen schließen
  document.querySelectorAll('.accordion-header.open').forEach(h => {
    if (h !== header) {
      h.classList.remove('open');
      h.nextElementSibling?.classList.add('hidden');
    }
  });

  header.classList.toggle('open', !isOpen);
  header.nextElementSibling?.classList.toggle('hidden', isOpen);

  if (!isOpen) {
    setTimeout(() => header.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 100);
  }
}

function toggleLeistung(leistungId) {
  const selected = [...BookingState.get('selectedServices')];
  const idx = selected.findIndex(s => s.id === leistungId);

  if (idx > -1) {
    // Remove completely
    selected.splice(idx, 1);
  } else {
    const leistung = findLeistungInCatalog(leistungId);
    if (leistung) {
      selected.push({
        id: leistung.id,
        name: leistung.name,
        bereich: leistung.bereich,
        price: calcLineTotal(leistung, 1),       // line total
        unitPrice: leistung.price,
        duration: calcLineDuration(leistung, 1), // line duration
        quantity: 1,
        maxQuantity: leistung.maxQuantity || 1,
        isMinimumPrice: !!leistung.isMinimumPrice,
        isMaximumPrice: !!leistung.isMaximumPrice,
        eterminId: leistung.eterminId || null
      });
    }
  }

  BookingState.set('selectedServices', selected);
  updateCardUI(leistungId);
  recalculatePricing();
  updateRepairNextButton();
}

function updateCardUI(leistungId) {
  const card = document.querySelector(`.svc-card[data-leistung="${leistungId}"]`);
  if (!card) return;

  const selected = BookingState.get('selectedServices') || [];
  const item = selected.find(s => s.id === leistungId);
  const qty = item?.quantity || 0;
  const maxQty = parseInt(card.dataset.maxQty || '1', 10);
  const leistung = findLeistungInCatalog(leistungId);

  card.classList.toggle('selected', qty > 0);

  // Update price + meta display using marginal calculation
  if (leistung) {
    const previewQty = Math.max(1, qty);
    const workPrice     = calcLineWork(leistung, previewQty);
    const totalDuration = calcLineDuration(leistung, previewQty);

    const priceEl = card.querySelector('.svc-card__price');
    if (priceEl) priceEl.textContent = pricePrefix(leistung) + formatLeistungPrice(workPrice) + ' €';

    const metaEl = card.querySelector('.svc-card__meta');
    if (metaEl) {
      const totalMaterial = (leistung.priceMaterial || 0) * previewQty;
      const materialPart = totalMaterial > 0 ? ` · zzgl. ca. ${formatLeistungPrice(totalMaterial)} € Material` : '';
      metaEl.textContent = ''; // clear before set
      metaEl.innerHTML = `${totalDuration} Minuten${materialPart}`;
    }
  }

  // Update stepper state (only present on maxQty > 1 cards)
  const stepper = card.querySelector('.qty-stepper');
  if (stepper) {
    const val = stepper.querySelector('.qty-stepper__value');
    const btns = stepper.querySelectorAll('.qty-stepper__btn');
    if (val) val.textContent = qty;
    if (btns[0]) btns[0].disabled = qty <= 0;
    if (btns[1]) btns[1].disabled = qty >= maxQty;
  }
}

function findLeistungInCatalog(leistungId) {
  if (!catalogData) return null;
  for (const b of catalogData.bereiche) {
    const match = b.leistungen.find(l => l.id === leistungId);
    if (match) return match;
  }
  return null;
}

/**
 * Compute total line price for a service at a given quantity, using marginal
 * pricing if the service has addPrice/addDuration set.
 *   work_total = priceWork + (qty - 1) × (addPrice ?? priceWork)
 *   material_total = priceMaterial × qty
 *   line_total = work_total + material_total
 */
function calcLineTotal(leistung, qty) {
  const q = Math.max(1, qty || 1);
  const work     = leistung.priceWork     || 0;
  const addPrice = leistung.addPrice     != null ? leistung.addPrice : work;
  const material = (leistung.priceMaterial || 0) * q;
  return work + (q - 1) * addPrice + material;
}

/** Work-only (no material) for display on catalog cards */
function calcLineWork(leistung, qty) {
  const q = Math.max(1, qty || 1);
  const work     = leistung.priceWork || 0;
  const addPrice = leistung.addPrice != null ? leistung.addPrice : work;
  return work + (q - 1) * addPrice;
}

function calcLineDuration(leistung, qty) {
  const q = Math.max(1, qty || 1);
  const baseDuration = leistung.duration || 0;
  const addDuration  = leistung.addDuration != null ? leistung.addDuration : baseDuration;
  return baseDuration + (q - 1) * addDuration;
}

function changeQty(leistungId, delta) {
  const selected = [...(BookingState.get('selectedServices') || [])];
  const idx = selected.findIndex(s => s.id === leistungId);
  const leistung = findLeistungInCatalog(leistungId);

  if (idx < 0) {
    if (delta <= 0 || !leistung) return;
    selected.push({
      id: leistung.id,
      name: leistung.name,
      bereich: leistung.bereich,
      price: calcLineTotal(leistung, 1),
      unitPrice: leistung.price,
      duration: calcLineDuration(leistung, 1),
      quantity: 1,
      maxQuantity: leistung.maxQuantity || 1,
      isMinimumPrice: !!leistung.isMinimumPrice,
      isMaximumPrice: !!leistung.isMaximumPrice,
      eterminId: leistung.eterminId || null
    });
  } else {
    const item = { ...selected[idx] };
    const maxQty = item.maxQuantity || 1;
    const newQty = (item.quantity || 1) + delta;

    if (newQty < 1) {
      selected.splice(idx, 1);
    } else {
      item.quantity = Math.min(maxQty, newQty);
      if (leistung) {
        item.price    = calcLineTotal(leistung, item.quantity);
        item.duration = calcLineDuration(leistung, item.quantity);
      }
      selected[idx] = item;
    }
  }

  BookingState.set('selectedServices', selected);
  updateCardUI(leistungId);
  recalculatePricing();
  updateRepairNextButton();
}

function updateRepairNextButton() {
  const btn = document.getElementById('btn-repair-next');
  if (!btn) return;
  const hasRepair = (BookingState.get('selectedServices') || [])
    .some(s => s.bereich !== 'Inspektion');
  btn.disabled = !hasRepair;
  btn.classList.toggle('pulse', hasRepair);
}

// ═══════════════════════════════════════════
// PRICING
// ═══════════════════════════════════════════

// „ab “ vor Mindestpreisen (Airtable „Mindestpreis“), „bis zu “ vor Höchstpreisen
// (Airtable „Hoechstpreis“). Die Beschreibung nennt, wovon der Betrag abhängt.
function pricePrefix(l) {
  if (!l) return '';
  if (l.isMinimumPrice) return 'ab ';
  if (l.isMaximumPrice) return 'bis zu ';
  return '';
}

function formatLeistungPrice(price) {
  return price.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function recalculatePricing() {
  const services = BookingState.get('selectedServices');
  if (services.length === 0) {
    BookingState.set('pricing', null);
    return;
  }

  const quantities = services.reduce((acc, s) => {
    acc[s.id] = s.quantity || 1;
    return acc;
  }, {});
  const payload = {
    serviceIds: services.map(s => s.id),
    quantities,
    vehicleType: BookingState.get('vehicleType') || 'ebike',
    bidexClass: BookingState.get('bidexClass'),
    locationType: BookingState.get('locationType'),
    site: BookingState.get('site'),
    travelTimeMinutes: BookingState.get('geoResult')?.travelTimeMinutes,
    // Rabatt-Gutschein (z. B. HERBSTBLITZ26) mitschicken → Server rechnet den
    // Rabatt in die Summe (nur wenn die Bedingung erfüllt ist, z. B. Inspektion).
    voucherCode: BookingState.get('voucherDiscount')?.code || null
  };
  console.log('[pricing] request →', payload);

  try {
    const res = await fetch(API_BASE + '/api/pricing/calculate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const pricing = await res.json();
    console.log('[pricing] response ←', pricing);
    BookingState.set('pricing', pricing);

    // Race-condition guard: merge server response against the CURRENT state.
    // Items that were removed by the user between request and response stay
    // removed — we only update prices/duration on items still in cart.
    const current = BookingState.get('selectedServices') || [];
    const byId = new Map(pricing.lineItems.map(i => [i.id, i]));
    const updated = current.map(s => {
      const item = byId.get(s.id);
      if (!item) return s; // server didn't price it (race): keep as-is
      return {
        ...s,
        price: item.price,
        unitPrice: item.unitPrice ?? s.unitPrice,
        duration: item.duration,
        quantity: item.quantity || s.quantity || 1,
        maxQuantity: item.maxQuantity || s.maxQuantity || 1,
        isMinimumPrice: !!item.isMinimumPrice,
        isMaximumPrice: !!item.isMaximumPrice,
        eterminId: item.eterminId || s.eterminId || null,
        includedInInspektion: !!item.includedInInspektion
      };
    });
    BookingState.set('selectedServices', updated);
  } catch (err) {
    console.error('Pricing error:', err);
  }
}
window.recalculatePricing = recalculatePricing;

// ═══════════════════════════════════════════
// CATALOG LOADING
// ═══════════════════════════════════════════

async function loadCatalog() {
  const vehicleType = BookingState.get('vehicleType') || 'ebike';
  try {
    const site = BookingState.get('site');
    const res = await fetch(`${API_BASE}/api/catalog/${vehicleType}` + (site ? `?site=${encodeURIComponent(site)}` : ''));
    catalogData = await res.json();
  } catch (err) {
    console.error('Catalog load error:', err);
  }
}

// Remove a service from the cart (called from sidebar summary)
function removeService(serviceId) {
  const services = BookingState.get('selectedServices').filter(s => s.id !== serviceId);
  BookingState.set('selectedServices', services);
  recalculatePricing();
  document.querySelectorAll('.svc-card').forEach(card => {
    if (card.dataset.leistung === serviceId) card.classList.remove('selected');
  });
  if (typeof updateRepairNextButton === 'function') updateRepairNextButton();
}

// Hooks für flow.js — werden beim Eintritt in die jeweiligen Screens aufgerufen.
// Registriere sie, indem flow.js die onEnter-Namen hier findet.
async function onEnterInspektionSelect() {
  if (!catalogData) await loadCatalog();
  renderInspektionOptions();
}

async function onEnterRepairCatalog() {
  if (!catalogData) await loadCatalog();
  renderAccordion();
}

// Reload catalog when vehicleType changes
// Standort (#16) bestimmt Angebot und Preise → wie beim Fahrzeugtyp neu laden.
BookingState.subscribe((key) => {
  if (key === 'vehicleType' || key === 'site') {
    BookingState.set('selectedServices', []);
    BookingState.set('pricing', null);
    loadCatalog();
  }
});

// Recalculate pricing when location or address verification changes,
// if services are already selected.
BookingState.subscribe((key) => {
  if ((key === 'locationType' || key === 'geoResult') &&
      (BookingState.get('selectedServices') || []).length > 0) {
    recalculatePricing();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  loadCatalog();
});
