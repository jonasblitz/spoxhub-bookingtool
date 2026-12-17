const { getCatalogForVehicle } = require('./catalog');
const config = require('./config');

/**
 * Finde eine Leistung im Katalog nach ID
 */
async function findLeistung(id, vehicleType, site = null) {
  const catalog = await getCatalogForVehicle(vehicleType || 'ebike', site);
  for (const bereich of catalog.bereiche) {
    const found = bereich.leistungen.find(l => l.id === id);
    if (found) return found;
  }
  return null;
}

// Anfahrts-Pauschale — Fallback, falls Airtable-Config nicht erreichbar. Der
// Live-Wert kommt aus Tabelle Konfiguration (`TravelFeeEUR`) — dieselbe einzige
// Quelle wie der Geo-Check (routes/api-geo.js). Im Einsatzgebiet gilt die
// Anfahrt IMMER; es gibt keine fahrzeitabhängige Staffelung mehr (Point-in-
// Polygon-Geo-Check liefert keine Fahrzeit).
const TRAVEL_FEE_FALLBACK_EUR = 20;

// Inspektions-Bonus: Fallback wenn Airtable-Konfiguration nicht erreichbar.
// Live-Werte kommen aus lib/config.js (Tabelle Konfiguration).
const INSPEKTION_FREE_MINUTES_FALLBACK = 60;
const RATE_PER_MINUTE_FALLBACK = 2; // €/min — universal

async function calculatePricing({ serviceIds, quantities, vehicleType, locationType, voucherDiscount, site = null }) {
  if (!vehicleType) vehicleType = 'ebike';
  quantities = quantities || {};

  // Konfiguration parallel laden (cached) — Fallback auf Code-Defaults bei Fehler.
  const INSPEKTION_FREE_MINUTES = await config.get('InspektionFreeMinutes', INSPEKTION_FREE_MINUTES_FALLBACK);
  const RATE_PER_MINUTE         = await config.get('RatePerMinuteEUR',      RATE_PER_MINUTE_FALLBACK);
  const TRAVEL_FEE_EUR          = await config.get('TravelFeeEUR',          TRAVEL_FEE_FALLBACK_EUR);

  const lineItems = [];

  for (const serviceId of serviceIds) {
    const leistung = await findLeistung(serviceId, vehicleType, site);
    if (!leistung) continue;

    const maxQty = leistung.maxQuantity || 1;
    const rawQty = Number(quantities[serviceId]) || 1;
    const qty = Math.max(1, Math.min(maxQty, rawQty));

    // Marginal calculation:
    //   work + material per item, where work is reduced from the 2nd unit onwards
    //   (if PreisZusatz/DauerZusatz are set in Airtable).
    const addPrice    = leistung.addPrice    != null ? leistung.addPrice    : leistung.priceWork;
    const addDuration = leistung.addDuration != null ? leistung.addDuration : leistung.duration;
    const material    = leistung.priceMaterial || 0;

    const totalWorkPrice    = leistung.priceWork + (qty - 1) * addPrice;
    const totalDuration     = leistung.duration  + (qty - 1) * addDuration;
    const totalMaterialCost = material * qty;
    const totalPrice        = totalWorkPrice + totalMaterialCost;

    lineItems.push({
      id: leistung.id,
      name: leistung.name,
      bereich: leistung.bereich,
      quantity: qty,
      unitPrice: leistung.price,
      price: totalPrice,
      workPrice: totalWorkPrice,
      materialPrice: totalMaterialCost,
      duration: totalDuration,
      materialkosten: leistung.materialkosten,
      materialsIncluded: leistung.materialsIncluded,
      maxQuantity: maxQty,
      isMinimumPrice: !!leistung.isMinimumPrice,
      isMaximumPrice: !!leistung.isMaximumPrice,
      eterminId: leistung.eterminId,
      inInspektionEnthalten: !!leistung.inInspektionEnthalten,
      includedInInspektion: false
    });
  }

  // Apply Inspektion bonus if Inspektion is in the cart
  const hasInspektion = lineItems.some(i => i.bereich === 'Inspektion');
  let inspektionOverage = null;

  if (hasInspektion) {
    const freebieItems = lineItems.filter(
      i => i.inInspektionEnthalten && i.bereich !== 'Inspektion'
    );
    const totalFreeMinutes = freebieItems.reduce((s, i) => s + i.duration, 0);

    if (freebieItems.length > 0) {
      // Each freebie line: zero out work cost, keep material
      freebieItems.forEach(i => {
        i.workPrice = 0;
        i.price = i.materialPrice;
        i.includedInInspektion = true;
      });

      // Pro-rata: anything beyond 60 minutes is charged at the standard rate
      if (totalFreeMinutes > INSPEKTION_FREE_MINUTES) {
        const overageMin = totalFreeMinutes - INSPEKTION_FREE_MINUTES;
        const overageCost = overageMin * RATE_PER_MINUTE;
        inspektionOverage = {
          minutes: overageMin,
          cost: Math.round(overageCost * 100) / 100,
          rate: RATE_PER_MINUTE
        };
      }
    }
  }

  const lineSubtotal = lineItems.reduce((sum, item) => sum + item.price, 0);
  const overageCost  = inspektionOverage?.cost || 0;
  const subtotal     = lineSubtotal + overageCost;
  // Anfahrt: Werkstatt = 0, Einsatz vor Ort = Pauschale (immer). Keine Fahrzeit.
  const travelFee    = locationType === 'werkstatt' ? 0 : TRAVEL_FEE_EUR;

  // Rabatt-Gutschein (z. B. HERBSTBLITZ26): nur anwenden, wenn die Bedingung
  // erfüllt ist (requiresBereich — z. B. eine Inspektion im Warenkorb).
  let appliedVoucher = null;
  if (voucherDiscount && Number(voucherDiscount.amount) > 0) {
    const bereichOk = !voucherDiscount.requiresBereich
      || lineItems.some(i => i.bereich === voucherDiscount.requiresBereich);
    if (bereichOk) {
      appliedVoucher = {
        code:      voucherDiscount.code || null,
        amount:    Number(voucherDiscount.amount),
        eterminId: voucherDiscount.eterminId || null
      };
    }
  }
  const discount = appliedVoucher ? appliedVoucher.amount : 0;
  const total        = Math.max(0, Math.round((subtotal + travelFee - discount) * 100) / 100);
  const estimatedDurationMinutes = lineItems.reduce((sum, item) => sum + item.duration, 0);

  // Einmaliger Auftrags-Puffer: zwischen Terminen X Min Zeit zum
  // Aufräumen/Übergeben. Wird in der Slot-Engine und im eTermin-Block
  // berücksichtigt; die Sidebar zeigt weiterhin die Service-Dauer ohne
  // Puffer (estimatedDurationMinutes). Wert kommt aus Airtable, Fallback 15.
  const APPOINTMENT_BUFFER_MINUTES = await config.get('AppointmentBufferMinutes', 15);
  const appointmentDurationMinutes = estimatedDurationMinutes + APPOINTMENT_BUFFER_MINUTES;

  return {
    lineItems,
    subtotal: Math.round(subtotal * 100) / 100,
    travelFee,
    total,
    estimatedDurationMinutes,
    appointmentDurationMinutes,
    appointmentBufferMinutes: APPOINTMENT_BUFFER_MINUTES,
    vehicleType,
    inspektionOverage,
    voucherDiscount: appliedVoucher,
    // Mindestens eine Leistung mit „ab“-Preis → Gesamtpreis ist ein Mindestbetrag.
    hasMinimumPrice: lineItems.some(i => i.isMinimumPrice && !i.includedInInspektion),
    // … mit „bis zu“-Preis → Gesamtpreis ist ein Höchstbetrag (beides zusammen: „ca.“).
    hasMaximumPrice: lineItems.some(i => i.isMaximumPrice && !i.includedInInspektion)
  };
}

module.exports = { calculatePricing, findLeistung };
