/**
 * KI-Analyse der Problembeschreibung (Feature 6, v1).
 *
 * Nimmt die Freitext-Problembeschreibung des Kunden (+ Fahrzeug, gewählte
 * Leistungen, Katalog) und liefert:
 *   1. extraMinutes      — Zeit-Zuschlag auf die geschätzte Dauer (nur additiv,
 *                          gedeckelt) → der Termin reserviert genug Zeit.
 *   2. vermuteteLeistungen— intern vermutete Zusatz-Leistungen (für die Werkstatt).
 *   3. werkstattNotiz     — 1–3 Sätze interne Einschätzung.
 *
 * KEINE kundenseitigen Zusatz-Positionen / kein Preisaufschlag in v1 — nur Zeit
 * + interne Notiz. FAIL-SOFT: wirft NIE; ohne ANTHROPIC_API_KEY inert.
 */

const Anthropic = require('@anthropic-ai/sdk');
const { getCatalogForVehicle } = require('./catalog');

const MODEL = process.env.AI_SUGGEST_MODEL || 'claude-sonnet-5';
const MAX_EXTRA_MINUTES = parseInt(process.env.AI_MAX_EXTRA_MINUTES || '60', 10);
const TIMEOUT_MS = parseInt(process.env.AI_SUGGEST_TIMEOUT_MS || '15000', 10);

let _client = null;
function isConfigured() { return !!process.env.ANTHROPIC_API_KEY; }
function client() {
  if (_client) return _client;
  // maxRetries:0 — im Flow schnell scheitern statt 2×Timeout warten (fail-soft).
  _client = new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 });
  return _client;
}

/** Kompakter Katalog als KI-Kontext: nur was fürs Mapping/Schätzen nötig ist. */
async function buildCatalogContext(vehicleType) {
  const cat = await getCatalogForVehicle(vehicleType || 'ebike');
  const items = [];
  for (const b of cat.bereiche || []) {
    for (const l of b.leistungen || []) {
      items.push({ id: l.id, bereich: b.name, name: l.name, dauerMin: l.duration, preisEur: l.price });
    }
  }
  return items;
}

const SYSTEM_PROMPT = `Du bist ein erfahrener Zweirad-Mechaniker-Meister (E-Bike/Cargobike) und unterstützt die Terminplanung eines mobilen Fahrrad-Service.

Eingabe (JSON): die Freitext-Problembeschreibung des Kunden, Fahrzeugtyp/Marke/Modell, die vom Kunden bereits GEWÄHLTEN Leistungen und der Leistungskatalog.

Aufgabe: Schätze auf Basis der Problembeschreibung
1) "extraMinutes": ZUSÄTZLICHE Arbeitszeit in Minuten, die über die bereits gewählten Leistungen hinaus realistisch nötig ist (z. B. Fehlersuche/Diagnose, absehbare Zusatzarbeiten). NUR additiv, nie negativ. 0, wenn die gewählten Leistungen das Problem bereits vollständig abdecken oder keine Beschreibung vorliegt. Sei konservativ und realistisch.
2) "vermuteteLeistungen": Liste zusätzlicher Arbeiten/Teile, auf die sich die Werkstatt vorbereiten sollte (intern, NICHT für den Kunden). Wenn eine Arbeit klar einer Katalog-Leistung entspricht, gib deren "catalogId" an (sonst null). Nur wirklich naheliegende Punkte, keine Spekulation ins Blaue.
3) "werkstattNotiz": 1–3 knappe Sätze auf Deutsch als interne Einschätzung für den Mechaniker.

Regeln:
- Verändere NICHT die gewählten Leistungen und schlage dem Kunden nichts vor — deine Ausgabe ist rein intern + steuert nur die reservierte Zeit.
- Wenn die Beschreibung vage/leer/irrelevant ist: extraMinutes=0, leere Liste, kurze neutrale Notiz.
- Antworte ausschließlich im vorgegebenen JSON-Schema.`;

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['extraMinutes', 'vermuteteLeistungen', 'werkstattNotiz'],
  properties: {
    extraMinutes: { type: 'integer' },
    vermuteteLeistungen: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['bezeichnung', 'catalogId', 'begruendung'],
        properties: {
          bezeichnung: { type: 'string' },
          catalogId:   { type: ['string', 'null'] },
          begruendung: { type: 'string' }
        }
      }
    },
    werkstattNotiz: { type: 'string' }
  }
};

/**
 * Analysiert die Problembeschreibung. Fail-soft — wirft NIE.
 * @returns {Promise<{ok?:boolean, skipped?:boolean, reason?:string, error?:string,
 *   extraMinutes?:number, vermuteteLeistungen?:Array, werkstattNotiz?:string, model?:string}>}
 */
async function analyzeProblem({ problemDescription, vehicleType, bike, selectedServices } = {}) {
  if (!isConfigured()) return { skipped: true, reason: 'ANTHROPIC_API_KEY not set' };
  const desc = String(problemDescription || '').trim();
  if (!desc) return { skipped: true, reason: 'no description' };

  try {
    const katalog = await buildCatalogContext(vehicleType);
    const input = {
      problem: desc.slice(0, 4000),
      fahrzeug: {
        typ: vehicleType === 'ebike' ? 'E-Bike' : 'Cargobike',
        marke: bike?.marke || null,
        modell: bike?.modell || null
      },
      gewaehlteLeistungen: (selectedServices || []).map(s => ({ id: s.id, name: s.name })),
      katalog
    };

    const response = await client().messages.create({
      model: MODEL,
      max_tokens: 900,
      // Thinking aus + niedrige Effort-Stufe: reine Extraktion, muss im Flow schnell
      // sein (kundenseitig). Strukturierte Ausgabe erzwingt valides JSON.
      thinking: { type: 'disabled' },
      output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: JSON.stringify(input) }]
    });

    if (response.stop_reason === 'refusal') {
      return { error: 'refusal' };
    }
    const textBlock = (response.content || []).find(b => b.type === 'text');
    if (!textBlock) return { error: 'no text block' };

    let parsed;
    try { parsed = JSON.parse(textBlock.text); }
    catch { return { error: 'unparseable JSON' }; }

    const extraMinutes = Math.max(0, Math.min(MAX_EXTRA_MINUTES, Math.round(Number(parsed.extraMinutes) || 0)));
    const vermuteteLeistungen = Array.isArray(parsed.vermuteteLeistungen)
      ? parsed.vermuteteLeistungen
          .filter(v => v && v.bezeichnung)
          .slice(0, 6)
          .map(v => ({
            bezeichnung: String(v.bezeichnung).slice(0, 160),
            catalogId: v.catalogId || null,
            begruendung: String(v.begruendung || '').slice(0, 240)
          }))
      : [];
    const werkstattNotiz = String(parsed.werkstattNotiz || '').slice(0, 800);

    const result = {
      ok: true,
      extraMinutes,
      vermuteteLeistungen,
      werkstattNotiz,
      model: response.model,
      usage: response.usage
    };
    console.log(`[ai-suggest] +${extraMinutes}min, ${vermuteteLeistungen.length} Vorschläge (${response.model})`);
    return result;
  } catch (err) {
    console.warn('[ai-suggest] analyzeProblem failed:', err.message);
    return { error: err.message };
  }
}

module.exports = { isConfigured, analyzeProblem, MAX_EXTRA_MINUTES };
