/**
 * KI-Analyse der Problembeschreibung (Feature 6, v2 — Checklisten-Ansatz).
 *
 * Statt frei über den Gesamtkatalog zu raten, bekommt das Modell die von den
 * Werkstatt-Checklisten KURATIERTE Zusatz-Leistungsliste (Defekt → Leistung,
 * aus Supabase) als GESCHLOSSENE Auswahl und ordnet der Freitext-Problem-
 * beschreibung die passenden Leistungen zu.
 *
 * Vorteile ggü. v1:
 *   - Keine Halluzination: Ausgabe sind Indizes in die vorgegebene Liste,
 *     werden server-seitig auf echte Leistungen gemappt.
 *   - Zusatzzeit ist DETERMINISTISCH = Summe der Leistungs-Dauer (aus AW),
 *     nicht vom Modell geschätzt.
 *   - Kleine Liste + kleines Modell (Haiku 4.5) → schnell (~1–3 s).
 *
 * Rückgabe (kompatibel zu v1, damit Endpoint/Notizen/Frontend unverändert):
 *   { ok, extraMinutes, vermuteteLeistungen[{bezeichnung,catalogId,begruendung}],
 *     werkstattNotiz, model, usage }
 * FAIL-SOFT: wirft NIE; ohne Key/Supabase oder ohne Beschreibung inert.
 */

const Anthropic = require('@anthropic-ai/sdk');
const { getChecklistServices } = require('./checklist-services');
const supabase = require('./supabase');

const MODEL = process.env.AI_SUGGEST_MODEL || 'claude-haiku-4-5';
const MAX_EXTRA_MINUTES = parseInt(process.env.AI_MAX_EXTRA_MINUTES || '60', 10);
const TIMEOUT_MS = parseInt(process.env.AI_SUGGEST_TIMEOUT_MS || '15000', 10);

let _client = null;
function isConfigured() { return !!process.env.ANTHROPIC_API_KEY && supabase.isConfigured(); }
function client() {
  if (_client) return _client;
  _client = new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });
  return _client;
}

/** Baut die kompakte, indizierte Auswahlliste (kuratierte Checklisten-Leistungen). */
function buildCatalogText(services) {
  return services.map((s, i) => {
    const kat = s.kategorie || (s.themen && s.themen[0]) || 'Allgemein';
    const themen = (s.themen && s.themen.length) ? ` {${s.themen.join(', ')}}` : '';
    return `#${i} [${kat}]${themen} ${s.name} (~${s.durationMin} Min)`;
  }).join('\n');
}

const SYSTEM_PROMPT = `Du bist Zweirad-Mechaniker-Meister und unterstützt die Terminplanung eines mobilen Fahrrad-Service.

Du bekommst die Freitext-Problembeschreibung eines Kunden und eine NUMMERIERTE Liste kuratierter Zusatz-Leistungen (aus den Werkstatt-Checklisten). Ordne der Beschreibung die Leistungen aus dieser Liste zu, auf die sich die Werkstatt vorbereiten sollte.

Regeln:
- Wähle AUSSCHLIESSLICH aus der vorgegebenen Liste, über die Index-Nummer (#). Erfinde nichts.
- Nur wirklich naheliegende Treffer. Lieber wenige, dafür treffsichere. Wenn nichts eindeutig passt oder die Beschreibung leer/vage ist: leere Liste.
- Ordne die Treffer nach Wahrscheinlichkeit — der WAHRSCHEINLICHSTE zuerst. Nur dieser wird für die eingeplante Zusatzzeit herangezogen; die übrigen sind Hinweise für die Werkstatt.
- Berücksichtige den Fahrzeugtyp und die bereits GEWÄHLTEN Leistungen (nicht doppelt vorschlagen, was schon gebucht ist).
- Schätze KEINE Zeiten — die Dauer steht in der Liste und wird separat verrechnet.
- "werkstattNotiz": 1–2 knappe Sätze interne Einschätzung für den Mechaniker (Deutsch).
- Antworte ausschließlich im vorgegebenen JSON-Schema.`;

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['matches', 'werkstattNotiz'],
  properties: {
    matches: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'begruendung'],
        properties: {
          index: { type: 'integer' },
          begruendung: { type: 'string' }
        }
      }
    },
    werkstattNotiz: { type: 'string' }
  }
};

// Haiku 4.5 kennt weder `effort` (Fehler) noch adaptive/disabled-thinking.
// Bei Haiku/älteren Modellen: minimaler Request (kein Thinking = schnell).
function isFastModel(model) {
  return /haiku|sonnet-4-5|opus-4-5/i.test(model);
}

/**
 * Analysiert die Problembeschreibung gegen die Checklisten-Leistungen.
 * FAIL-SOFT — wirft NIE.
 */
async function analyzeProblem({ problemDescription, vehicleType, bike, selectedServices } = {}) {
  if (!isConfigured()) return { skipped: true, reason: 'ANTHROPIC_API_KEY or Supabase not configured' };
  const desc = String(problemDescription || '').trim();
  if (!desc) return { skipped: true, reason: 'no description' };

  try {
    const services = await getChecklistServices();
    if (!services.length) return { skipped: true, reason: 'no checklist services' };

    const catalogText = buildCatalogText(services);
    const userInput = {
      problem: desc.slice(0, 4000),
      fahrzeug: {
        typ: vehicleType === 'ebike' ? 'E-Bike' : 'Cargobike',
        marke: bike?.marke || null,
        modell: bike?.modell || null
      },
      gewaehlteLeistungen: (selectedServices || []).map(s => s.name).filter(Boolean)
    };

    const req = {
      model: MODEL,
      max_tokens: 700,
      // System + statische Auswahlliste als (potenziell) cachebarer Prefix;
      // der variable Problemtext steht im User-Turn danach.
      system: [
        { type: 'text', text: SYSTEM_PROMPT },
        {
          type: 'text',
          text: `KURATIERTE LEISTUNGSLISTE (nur hieraus auswählen, per #Index):\n${catalogText}`,
          cache_control: { type: 'ephemeral', ttl: '1h' }
        }
      ],
      messages: [{ role: 'user', content: JSON.stringify(userInput) }],
      output_config: { format: { type: 'json_schema', schema: OUTPUT_SCHEMA } }
    };
    // Nur bei Modellen, die es unterstützen, Thinking abschalten + Effort setzen.
    if (!isFastModel(MODEL)) {
      req.thinking = { type: 'disabled' };
      req.output_config.effort = 'low';
    }

    const response = await client().messages.create(req);

    if (response.stop_reason === 'refusal') return { error: 'refusal' };
    const textBlock = (response.content || []).find(b => b.type === 'text');
    if (!textBlock) return { error: 'no text block' };

    let parsed;
    try { parsed = JSON.parse(textBlock.text); }
    catch { return { error: 'unparseable JSON' }; }

    // Indizes → echte Leistungen (dedupe, Bereichs-Check).
    const seen = new Set();
    const picked = [];
    for (const m of (Array.isArray(parsed.matches) ? parsed.matches : [])) {
      const i = Number(m?.index);
      if (!Number.isInteger(i) || i < 0 || i >= services.length || seen.has(i)) continue;
      seen.add(i);
      picked.push({ svc: services[i], begruendung: String(m?.begruendung || '').slice(0, 240) });
      if (picked.length >= 6) break;
    }

    // Nur die WAHRSCHEINLICHSTE Leistung (erster Treffer) bestimmt die
    // eingeplante Zusatzzeit; die weiteren Treffer sind nur Werkstatt-Hinweise.
    const topMinutes = picked.length ? (picked[0].svc.durationMin || 0) : 0;
    const extraMinutes = Math.max(0, Math.min(MAX_EXTRA_MINUTES, Math.round(topMinutes)));
    const vermuteteLeistungen = picked.map(p => ({
      bezeichnung: p.svc.name,
      catalogId: p.svc.eterminId || p.svc.id || null,
      begruendung: p.begruendung
    }));
    const werkstattNotiz = String(parsed.werkstattNotiz || '').slice(0, 800);

    console.log(`[ai-suggest] +${extraMinutes}min, ${vermuteteLeistungen.length} Checklisten-Treffer (${response.model})`);
    return {
      ok: true,
      extraMinutes,
      vermuteteLeistungen,
      werkstattNotiz,
      model: response.model,
      usage: response.usage
    };
  } catch (err) {
    console.warn('[ai-suggest] analyzeProblem failed:', err.message);
    return { error: err.message };
  }
}

module.exports = { isConfigured, analyzeProblem, MAX_EXTRA_MINUTES };
