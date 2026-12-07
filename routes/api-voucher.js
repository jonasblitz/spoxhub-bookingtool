/**
 * Voucher redemption — for internal testing & comp bookings.
 *
 * A valid code marks the deposit as paid (Anzahlung) WITHOUT charging the
 * customer. eTermin still gets the `appattrib=1` marker (via the same payment
 * flow as PayPal). Real payment via PayPal stays the default path.
 *
 * Codes live in env `TEST_VOUCHER_CODES` as a comma-separated list. Codes are
 * case-insensitive and whitespace-trimmed when compared.
 */
const express = require('express');
const router = express.Router();

function validCodes() {
  return String(process.env.TEST_VOUCHER_CODES || '')
    .split(',')
    .map(c => c.trim().toUpperCase())
    .filter(Boolean);
}

function isValidVoucher(code) {
  if (!code || typeof code !== 'string') return false;
  return validCodes().includes(code.trim().toUpperCase());
}

// ─── Rabatt-Gutscheine ──────────────────────────────────────────────────────
// Anders als die Test-/Comp-Codes oben: diese UMGEHEN die Zahlung NICHT. Sie
// geben einen Rabatt auf den Rechnungsbetrag; die Anzahlung (PayPal) bleibt.
//   amount          — Rabatt in €
//   eterminId       — eTermin-Leistung, die als Rabatt-Position mitgebucht wird
//   requiresBereich — Gutschein gilt nur, wenn eine Leistung dieses Bereichs im
//                     Warenkorb ist (z. B. 'Inspektion')
const DISCOUNT_VOUCHERS = {
  HERBSTBLITZ26: { amount: 20, eterminId: 696402, requiresBereich: 'Inspektion' }
};

function getDiscountVoucher(code) {
  if (!code || typeof code !== 'string') return null;
  return DISCOUNT_VOUCHERS[code.trim().toUpperCase()] || null;
}

router.post('/redeem', (req, res) => {
  const code = (req.body?.code || '').trim();
  if (!code) return res.status(400).json({ valid: false, error: 'Bitte Code eingeben.' });

  // 1) Rabatt-Gutschein? (reduziert die Rechnung, Zahlung läuft normal weiter)
  const disc = getDiscountVoucher(code);
  if (disc) {
    return res.json({
      valid: true, type: 'discount', code: code.toUpperCase(),
      amount: disc.amount, eterminId: disc.eterminId, requiresBereich: disc.requiresBereich
    });
  }

  // 2) Test-/Comp-Code? (umgeht die Zahlung — interne Buchungen)
  if (isValidVoucher(code)) {
    return res.json({ valid: true, type: 'comp', code: code.toUpperCase(), amount: 20 });
  }

  return res.status(400).json({ valid: false, error: 'Gutscheincode ungültig.' });
});

// Export the helpers so other modules (api-booking) can re-validate server-side.
module.exports = router;
module.exports.isValidVoucher = isValidVoucher;
module.exports.getDiscountVoucher = getDiscountVoucher;
