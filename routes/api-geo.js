const express = require('express');
const router = express.Router();
const { geocodeAddress } = require('../lib/traveltime');
const { getActiveMobileCalendars } = require('../lib/calendars');
const { calendarsForLocation } = require('../lib/service-areas');
const config = require('../lib/config');

// Fallback wenn Airtable-Config nicht erreichbar — Live-Wert kommt aus Tabelle Konfiguration.
const TRAVEL_FEE_FALLBACK_EUR = 20;

router.post('/check', async (req, res) => {
  const { address } = req.body;
  if (!address) return res.status(400).json({ error: 'Keine Adresse angegeben' });

  // Travel-Fee jetzt zentral aus Konfiguration (mit Fallback).
  const TRAVEL_FEE_EUR = await config.get('TravelFeeEUR', TRAVEL_FEE_FALLBACK_EUR);

  // Mock fallback if TomTom key missing (dev only)
  if (!process.env.TOMTOM_API_KEY) {
    console.warn('[geo] TomTom not configured — mock response');
    const mobileCals = await getActiveMobileCalendars();
    return res.json({
      reachable: true,
      travelTimeMinutes: 12,
      travelFee: TRAVEL_FEE_EUR,
      calendarId: mobileCals[0]?.id || 211614,
      address
    });
  }

  // 1. Geocode address → lat/lng
  let coords;
  try {
    coords = await geocodeAddress(address);
  } catch (err) {
    console.error('[geo] geocode error:', err.message);
    return res.status(500).json({ error: 'Fehler bei der Adressprüfung. Bitte versuche es erneut.' });
  }
  if (!coords) {
    return res.json({ reachable: false, error: 'Adresse konnte nicht gefunden werden.' });
  }

  // 2. For each active mobile calendar, check reachability in parallel
  const mobileCals = await getActiveMobileCalendars();
  if (mobileCals.length === 0) {
    return res.json({
      reachable: false,
      error: 'Aktuell sind keine mobilen Termine verfügbar.',
      address: coords.label
    });
  }

  // 3. Point-in-Polygon: welche Kalender-Gebiete enthalten den Punkt? (0 API-Calls)
  let matchingIds;
  try {
    matchingIds = await calendarsForLocation(coords.lat, coords.lng);
  } catch (err) {
    console.error('[geo] calendars_for_location error:', err.message);
    return res.status(500).json({ error: 'Fehler bei der Adressprüfung. Bitte versuche es erneut.' });
  }

  // Nur aktive Mobil-Kalender zulassen und mit Airtable-Daten (Name/Prio) mergen.
  const idSet = new Set(matchingIds);
  const eligible = mobileCals
    .filter(cal => idSet.has(Number(cal.id)))
    .sort((a, b) => (a.prio - b.prio)); // Tie-Break: niedrigere Priorität-Zahl gewinnt

  console.log(`[geo] point-in-polygon "${coords.label}": eligible=[${eligible.map(c => c.name).join(', ') || '–'}]`);

  if (eligible.length === 0) {
    return res.json({
      reachable: false,
      error: 'Diese Adresse liegt leider außerhalb unseres Einsatzgebiets.',
      address: coords.label,
      coords
    });
  }

  const best = eligible[0];
  res.json({
    reachable: true,
    travelFee: TRAVEL_FEE_EUR,
    calendarId: best.id,
    calendarName: best.name,
    address: coords.label,
    coords,
    eligible: eligible.map(e => ({ calendarId: e.id, name: e.name }))
  });
});

module.exports = router;
