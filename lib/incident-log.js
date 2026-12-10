/**
 * incident-log — lokales, append-only Audit-Log für Zahlungs-/Buchungsvorfälle.
 *
 * WARUM: Das bisherige Sicherheitsnetz (FailedBookings) liegt in Airtable, das
 * vom Server zeitweise nicht erreichbar ist (ConnectTimeoutError). Beim Orphan-
 * Capture-Vorfall Battermann (Nov 2026) ging deshalb JEDE Spur verloren — kein
 * Termin, kein Refund, kein Log. Dieses Log schreibt lokal auf Platte (fail-soft,
 * blockiert nie), entkoppelt von jedem externen Dienst, und enthält einen
 * vollständigen State-Snapshot, aus dem sich ein Termin rekonstruieren lässt.
 *
 * Format: eine JSON-Zeile pro Eintrag (JSONL) in data/incidents.jsonl.
 */
const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, '..', 'data', 'incidents.jsonl');

/** Hängt einen Eintrag an. Fail-soft: wirft nie, blockiert nie. */
function append(entry) {
  try {
    const rec = Object.assign({ ts: new Date().toISOString() }, entry || {});
    fs.appendFileSync(LOG_FILE, JSON.stringify(rec) + '\n');
    return true;
  } catch (e) {
    console.error('[incident-log] append failed:', e.message);
    return false;
  }
}

/**
 * Kompakter, rekonstruktionstauglicher Snapshot des Buchungs-States.
 * Bewusst nur die Felder, die man zum Nachbauen eines Termins braucht.
 */
function snapshotState(state) {
  if (!state || typeof state !== 'object') return null;
  const c = state.customer || {};
  return {
    customer: {
      anrede: c.anrede || '', vorname: c.vorname || '', name: c.name || '',
      email: c.email || '', mobil: c.mobil || '',
      strasse: c.strasse || '', plz: c.plz || '', ort: c.ort || '',
      rechnungFirma: c.rechnungFirma || undefined,
      rechnungStrasse: c.rechnungStrasse || undefined,
      rechnungPlz: c.rechnungPlz || undefined,
      rechnungOrt: c.rechnungOrt || undefined
    },
    vehicleType: state.vehicleType || null,
    bike: state.bike || null,
    locationType: state.locationType || null,
    address: state.address || null,
    addressNotes: state.addressNotes || null,
    selectedSlot: state.selectedSlot || null,
    serviceType: state.serviceType || null,
    selectedServices: (state.selectedServices || []).map(s => ({
      name: s.name, price: s.price, eterminId: s.eterminId,
      bereich: s.bereich, quantity: s.quantity
    })),
    pricing: state.pricing
      ? { total: state.pricing.total, travelFee: state.pricing.travelFee,
          estimatedDurationMinutes: state.pricing.estimatedDurationMinutes }
      : null,
    problemDescription: state.problemDescription || null,
    payment: state.payment || null
  };
}

module.exports = { append, snapshotState, LOG_FILE };
