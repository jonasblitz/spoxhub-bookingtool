/**
 * Slot Generator — Cluster-Greedy.
 *
 * Generates available slot start times for a single calendar on a single day,
 * given the calendar's working hours, lunch-break window, travel buffer and
 * existing appointments.
 *
 * Rules (per user spec):
 *   1. Sundays are closed; Saturdays only when calendar.samstagsAktiv.
 *   2. The first slot of the day starts exactly at workingStart (no rounding).
 *   3. Subsequent slot candidates are placed on a 15-minute grid.
 *   4. Cluster-Greedy: only ONE candidate per "gap" — the earliest that fits.
 *   5. Lunch break: dynamic within [pausenFenstrStart, pausenFenstrEnde]:
 *        - if any appointment overlaps the window, pause locks right after the
 *          latest such appointment (must still fit before pausenFenstrEnde)
 *        - else pause defaults to pausenFenstrStart
 *   6. A new candidate that would push the pause past pausenFenstrEnde is
 *      rejected — i.e. its end time + pausenLaenge <= pausenFenstrEnde when it
 *      reaches into the window.
 *   7. Working day end: candidate.end <= workingEnd.
 *   8. Travel buffer (mobile only) inserted between the candidate and the next
 *      gap start.
 *   9. Travel from depot to first appointment is already baked into workingStart.
 */

// ─── Time helpers (HH:MM ↔ minutes since midnight) ──────────────────────────

function parseHM(hm) {
  if (!hm || typeof hm !== 'string') return null;
  const m = hm.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function formatHM(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function ceil15(minutes) {
  return Math.ceil(minutes / 15) * 15;
}

// ─── Day-of-week check ──────────────────────────────────────────────────────

function isDayOpen(date, calendar) {
  // date format: 'YYYY-MM-DD'
  const dow = new Date(date + 'T00:00:00').getDay(); // 0=Sun, 6=Sat
  if (dow === 0) return false;                            // Sunday closed
  if (dow === 6 && !calendar.samstagsAktiv) return false; // Saturday gated
  return true;
}

// ─── Pause computation (Optimierer: minimal blockierend) ─────────────────────

/**
 * Verschmilzt überlappende/berührende Minuten-Ranges zu disjunkten Blöcken.
 */
function mergeRanges(ranges) {
  const sorted = (ranges || [])
    .filter(r => r && r.end > r.start)
    .map(r => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Freie Pausen-START-Positionen (früheste & späteste) im Pausenfenster, gegeben
 * die ROHEN Hindernisse (Termine/Sperren OHNE Puffer — eine Pause darf direkt an
 * einen Termin anschließen, es wird ja nicht gefahren).
 *
 * Modell "schwebende Pause": die Pause ist eine pauseLength-Reservierung
 * irgendwo im Fenster; sie wird nicht vorab fixiert.
 *   - pMin == pMax  → nur eine Position möglich (durch Buchungen "gepinnt")
 *   - pMin <  pMax  → noch flexibel
 *   - null          → kein pauseLength-Block passt (Fenster zu voll / außerhalb
 *                     der Arbeitszeit, z.B. Blitz 1: Fenster 14–16, Ende 14:00)
 *
 * @returns {{pMin:number, pMax:number}|null}  (Minuten seit Mitternacht)
 */
function feasiblePauseRange(rawObstacles, workingStart, workingEnd, winStart, winEnd, pauseLength) {
  if (!pauseLength) return null;
  const lo = Math.max(winStart, workingStart);
  const hi = Math.min(winEnd, workingEnd);
  if (hi - lo < pauseLength) return null;

  const obst = mergeRanges((rawObstacles || [])
    .filter(o => o.end > lo && o.start < hi)
    .map(o => ({ start: Math.max(o.start, lo), end: Math.min(o.end, hi) })));

  let pMin = null, pMax = null, cursor = lo;
  const consider = (s, e) => {
    if (e - s >= pauseLength) {
      if (pMin === null) pMin = s;
      pMax = e - pauseLength;
    }
  };
  for (const o of obst) {
    if (o.start > cursor) consider(cursor, o.start);
    cursor = Math.max(cursor, o.end);
  }
  if (cursor < hi) consider(cursor, hi);
  return pMin === null ? null : { pMin, pMax };
}

/**
 * Cluster-Greedy Anker-Paare für EINEN Zeitbereich [rangeStart, rangeEnd]:
 * pro Lücke ein "früher" Kandidat am Lücken-Anfang und (falls Platz) ein
 * "später" am Lücken-Ende. `blocked` = Hindernisse INKL. Puffer; nur die
 * Teile im Bereich zählen. Der allererste Slot startet exakt bei rangeStart.
 *
 * @returns {Array<{start,end,label}>}  (HH:MM-Strings)
 */
function generateCandidates(rangeStart, rangeEnd, blocked, duration) {
  const mkSlot = (s, e) => ({ start: formatHM(s), end: formatHM(e), label: `${formatHM(s)} Uhr` });
  const inRange = mergeRanges((blocked || [])
    .filter(b => b.end > rangeStart && b.start < rangeEnd)
    .map(b => ({ start: Math.max(b.start, rangeStart), end: Math.min(b.end, rangeEnd) })));

  const out = [];
  let pointer = rangeStart;
  let isFirstGap = true;

  for (let i = 0; i <= inRange.length; i++) {
    const blocker = inRange[i];                 // undefined for the trailing gap
    const gapEnd  = blocker ? blocker.start : rangeEnd;

    if (pointer < gapEnd) {
      const earlyStart = isFirstGap ? rangeStart : ceil15(pointer);
      const earlyEnd   = earlyStart + duration;
      let earlyPlaced = false;
      if (earlyEnd <= rangeEnd && earlyStart < gapEnd && earlyEnd <= gapEnd) {
        out.push(mkSlot(earlyStart, earlyEnd));
        earlyPlaced = true;
      }
      if (earlyPlaced) {
        const lateStart = Math.floor((gapEnd - duration) / 15) * 15;
        const lateEnd   = lateStart + duration;
        if (lateStart >= pointer && lateEnd <= gapEnd && lateEnd <= rangeEnd
            && lateStart > earlyStart && lateStart >= earlyEnd) {
          out.push(mkSlot(lateStart, lateEnd));
        }
      }
    }

    if (blocker) pointer = Math.max(pointer, blocker.end);
    isFirstGap = false;
  }
  return out;
}

// ─── Main slot generator ────────────────────────────────────────────────────

/**
 * Generate slot candidates for a day.
 *
 * @param {string} date       — 'YYYY-MM-DD'
 * @param {object} calendar   — entry from lib/calendars.js
 * @param {number} duration   — service duration in minutes (>=1)
 * @param {Array<{start:string,end:string}>} existingAppointments — existing appointments,
 *           start/end in 'YYYY-MM-DD HH:MM' or just 'HH:MM' (assumed same date).
 * @returns {Array<{start:string,end:string}>}  candidate slots (HH:MM strings)
 */
function generateSlots(date, calendar, duration, existingAppointments = [], options = {}) {
  if (!isDayOpen(date, calendar)) return [];

  // Frühestens für den Folgetag buchbar — heute und Vergangenheit sperren.
  // Berlin-Zeit, weil der Server in UTC laufen kann.
  const todayBerlin = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  // Ausnahme (01.12.): SpoxHub-Theke (options.allowToday) plant auch heute ein, ab jetzt.
  if (date < todayBerlin || (date === todayBerlin && !options.allowToday)) return [];

  const workingStart = parseHM(calendar.arbeitszeitStart);
  const workingEnd   = parseHM(calendar.arbeitszeitEnde);
  if (workingStart == null || workingEnd == null) return [];

  const pauseWinStart = parseHM(calendar.pausenFenstrStart) ?? 12 * 60;
  const pauseWinEnd   = parseHM(calendar.pausenFenstrEnde)  ?? 14 * 60;
  const pauseLength   = Number(calendar.pausenLaenge) || 0;

  // Travel-Buffer (nur mobile Kalender): pro Kalender > Aufruf-Default
  // (kommt z.B. aus Tabelle Konfiguration in etermin.js) > Code-Fallback 25.
  const defaultTravelBuffer = Number(options.defaultTravelBuffer);
  const travelBuffer  = (calendar.typ === 'mobil')
    ? (Number(calendar.travelBufferMin)
        || (Number.isFinite(defaultTravelBuffer) ? defaultTravelBuffer : 25))
    : 0;

  // Convert appointments to minute ranges, including the BlockedApp flag.
  // Filter out anything entirely outside working hours (Starttermin, Feierabend, …).
  // Also detect our own auto-pause marker — those count as blocked.
  const aptsRaw = (existingAppointments || [])
    .map(a => {
      const norm = normalizeAppointment(a, date);
      if (!norm) return null;
      const isAutoPause = (a.Notes || '').includes('[auto-pause-v1]');
      // Optionale tageszeitabhängige Fahrzeit-Puffer (Stufe B): von etermin.js
      // pro Termin vorberechnet (gerichtet, asymmetrisch). Fehlen sie, greift
      // unten der fixe travelBuffer.
      const preBufferMin  = Number.isFinite(+a.preBufferMin)  ? +a.preBufferMin  : null;
      const postBufferMin = Number.isFinite(+a.postBufferMin) ? +a.postBufferMin : null;
      return { ...norm, blocked: !!a.BlockedApp || isAutoPause, preBufferMin, postBufferMin };
    })
    .filter(Boolean);

  // Memory-Reservierungen aus dem In-Memory-Store (lib/reservations.js) werden
  // als "Real-Apt"-Equivalente eingespeist: sie blockieren den Slot inkl. Travel-
  // Buffer auf Mobil-Kalendern, wie ein echter Termin. start/end sind in Minuten.
  const extraBlockedRanges = Array.isArray(options.extraBlockedRanges)
    ? options.extraBlockedRanges
    : [];
  for (const r of extraBlockedRanges) {
    const start = Number(r.startMin ?? r.start);
    const end   = Number(r.endMin   ?? r.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    aptsRaw.push({ start, end, blocked: false }); // blocked:false → durchläuft Travel-Buffer-Logik
  }

  // Heute (nur Theke): Vergangenes wie eine Sperre behandeln, erster Slot ab jetzt (15-min-Raster).
  if (date === todayBerlin) {
    const nowHM = new Date().toLocaleTimeString('sv-SE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
    const nowMin = ceil15(parseHM(nowHM));
    if (nowMin > workingStart) aptsRaw.push({ start: workingStart, end: Math.min(nowMin, workingEnd), blocked: true });
  }

  const aptsInWindow = aptsRaw
    .filter(a => a.end > workingStart && a.start < workingEnd)
    .sort((x, y) => x.start - y.start);

  const realApts    = aptsInWindow.filter(a => !a.blocked);
  const blockedApts = aptsInWindow.filter(a =>  a.blocked);

  // Build the obstacle list (ohne Pause):
  //   - real apts get the travel buffer on BOTH sides:
  //       end + buffer  → next slot must wait for the tech to arrive at next address
  //       start - buffer → previous slot must end early enough to leave for this one
  //     Clamped to workingStart so the first apt's pre-buffer doesn't push us
  //     before the working day. (Depot-to-first-apt travel time is already
  //     baked into workingStart, but a NEW slot booked before the first apt
  //     still needs the travel buffer to the existing first apt.)
  //   - blocked apts (manual eTermin Sperren) get no buffer.
  const obstacles = [];
  realApts.forEach(a => {
    // Pro-Termin-Puffer (Stufe B, gerichtet) falls vorhanden, sonst fixer Puffer.
    const pre  = (a.preBufferMin  != null) ? a.preBufferMin  : travelBuffer;
    const post = (a.postBufferMin != null) ? a.postBufferMin : travelBuffer;
    obstacles.push({
      start: Math.max(workingStart, a.start - pre),
      end:   a.end + post,
      kind:  'apt'
    });
  });
  blockedApts.forEach(a => {
    obstacles.push({ start: a.start, end: a.end, kind: 'blocked' });
  });

  // ─── Pause: schwebend ("floating") ───────────────────────────────────────────
  // Die Pause wird NICHT vorab als Block gesetzt. Sie ist eine pauseLength-
  // Reservierung irgendwo im Fenster. Solange sie flexibel ist, teilt sie den
  // Tag in zwei überlappende Regionen und wird erst konkret, wenn Buchungen sie
  // festlegen (Pinning). Sonderfälle:
  //   - liegt bereits eine Sperre / materialisierte Auto-Pause im Fenster →
  //     als fixer Block behandeln (ganzer Tag um sie herum).
  //   - kein pauseLength / Fenster außerhalb der Arbeitszeit (z.B. Blitz 1) →
  //     ganzer Tag ohne Pausen-Reservierung.
  const fixedInWindow = blockedApts.some(a => a.end > pauseWinStart && a.start < pauseWinEnd);

  // Freie Pausen-Positionen anhand der ROHEN Termine (ohne Puffer).
  const rawInWindow = aptsInWindow.map(a => ({ start: a.start, end: a.end }));
  const feasible = (pauseLength && !fixedInWindow)
    ? feasiblePauseRange(rawInWindow, workingStart, workingEnd, pauseWinStart, pauseWinEnd, pauseLength)
    : null;

  let candidates;
  if (!feasible) {
    // Ganzer Tag, Hindernisse inkl. evtl. fixer Pause/Sperre.
    candidates = generateCandidates(workingStart, workingEnd, obstacles, duration);
  } else {
    // Region A (vor Pause): bis zum spätest-möglichen Pausenbeginn.
    // Region B (nach Pause): ab dem frühest-möglichen Pausenende.
    const regionA = generateCandidates(workingStart, feasible.pMax, obstacles, duration);
    const regionB = generateCandidates(feasible.pMin + pauseLength, workingEnd, obstacles, duration);

    // Union + Dedup: überlappende Angebote entfernen, das früher startende behalten.
    const all = [...regionA, ...regionB]
      .sort((x, y) => x.start.localeCompare(y.start) || x.end.localeCompare(y.end));
    candidates = [];
    for (const c of all) {
      const prev = candidates[candidates.length - 1];
      if (prev && c.start < prev.end) continue; // Überlappung → früheres behalten
      candidates.push(c);
    }
  }

  return candidates;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Normalize an appointment object to { start, end } in minutes-since-midnight.
 * Accepts:
 *   - { start: 'YYYY-MM-DD HH:MM', end: '...' }
 *   - { start: 'YYYY-MM-DDTHH:MM:SS', end: '...' }
 *   - { Start, End } (eTermin shape)
 *   - { start: 'HH:MM', end: '...' }
 * Returns null if the appointment is on a different date or unparseable.
 */
function normalizeAppointment(apt, date) {
  const s = apt.start || apt.Start || apt.startTime || apt.StartTime
         || apt.StartDateTime || apt.Startdatetime;
  const e = apt.end   || apt.End   || apt.endTime   || apt.EndTime
         || apt.EndDateTime || apt.Enddatetime;
  if (!s || !e) return null;

  const sParsed = extractTime(s, date);
  const eParsed = extractTime(e, date);
  if (sParsed == null || eParsed == null) return null;

  return { start: sParsed, end: eParsed };
}

function extractTime(str, date) {
  if (typeof str !== 'string') return null;
  // YYYY-MM-DD HH:MM[:SS] or YYYY-MM-DDTHH:MM[:SS]
  const dt = str.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (dt) {
    if (date && dt[1] !== date) return null; // wrong date
    return parseInt(dt[2], 10) * 60 + parseInt(dt[3], 10);
  }
  // Plain HH:MM
  const t = str.match(/^(\d{1,2}):(\d{2})/);
  if (t) return parseInt(t[1], 10) * 60 + parseInt(t[2], 10);
  return null;
}

module.exports = {
  generateSlots,
  // Helpers exposed for testing / re-use
  parseHM,
  formatHM,
  ceil15,
  isDayOpen,
  feasiblePauseRange,
  generateCandidates
};
