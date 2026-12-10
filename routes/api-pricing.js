const express = require('express');
const router = express.Router();
const { calculatePricing } = require('../lib/pricing');
const voucher = require('./api-voucher');

router.post('/calculate', async (req, res) => {
  const { serviceIds, quantities, vehicleType, locationType, travelTimeMinutes, voucherCode } = req.body;

  if (!serviceIds || !Array.isArray(serviceIds) || serviceIds.length === 0) {
    return res.status(400).json({ error: 'Keine Leistungen angegeben' });
  }

  try {
    // Rabatt-Gutschein serverseitig auflösen (Betrag/eTermin-ID NICHT vom Client).
    const disc = voucherCode ? voucher.getDiscountVoucher(voucherCode) : null;
    const voucherDiscount = disc ? { ...disc, code: String(voucherCode).trim().toUpperCase() } : null;
    const result = await calculatePricing({ serviceIds, quantities, vehicleType, locationType, travelTimeMinutes, voucherDiscount });
    res.json(result);
  } catch (err) {
    console.error('Pricing error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
