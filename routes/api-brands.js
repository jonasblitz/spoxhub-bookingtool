const express = require('express');
const router = express.Router();
const { loadBrands } = require('../lib/brands');
const { resolveSite } = require('../lib/sites');

router.get('/', async (req, res) => {
  const site = resolveSite(req.query.site);
  if (!site) return res.status(400).json({ error: 'Unbekannter Standort' });
  try {
    const brands = await loadBrands(site.code);
    res.json(brands);
  } catch (err) {
    console.error('Brands error:', err.message);
    res.status(500).json({ error: 'Marken konnten nicht geladen werden.' });
  }
});

module.exports = router;
