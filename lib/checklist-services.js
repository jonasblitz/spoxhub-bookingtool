/**
 * Checklisten-Leistungen (Feature 6, v2).
 *
 * Lädt die von den Werkstatt-Checklisten kuratierten Zusatz-Leistungen aus
 * Supabase: checklist_questions (Prüfpunkte) → checklist_question_services →
 * services. Das ist die "Defekt → Zusatzleistung"-Verknüpfung, die die
 * KI-Analyse als geschlossene Auswahlliste bekommt (statt frei über den
 * Gesamtkatalog zu raten).
 *
 * Ergebnis: pro Leistung { id, name, kategorie, themen[], aw, durationMin,
 * eterminId }. durationMin kommt aus services.duration_minutes wenn gepflegt,
 * sonst aus aw × AW_MINUTES (Radblitz-Arbeitswert ≈ 6 Min, aus den gepflegten
 * Datensätzen abgeleitet). 1-Stunden-In-Process-Cache.
 *
 * FAIL-SOFT: ohne Supabase-Konfiguration oder bei Fehler → leere Liste.
 */

const supabase = require('./supabase');

const TTL_MS = 60 * 60 * 1000; // 1h
const AW_MINUTES = parseFloat(process.env.CHECKLIST_AW_MINUTES || '6');

let _cache = null;
let _cacheAt = 0;

async function loadFromSupabase() {
  const supa = supabase.getAdminClient();
  // Join-Tabelle → Prüfpunkt (für Thema) + Leistung. !inner, damit nur echte
  // Verknüpfungen kommen. PostgREST-Embedding über die uuid-FKs.
  const { data, error } = await supa
    .from('checklist_question_services')
    .select('service:services!inner(id,name,kategorie,aw,duration_minutes,etermin_id,is_active),question:checklist_questions!inner(topic:checklist_topics(name))');
  if (error) throw new Error(error.message || 'checklist query failed');

  const byId = new Map();
  for (const row of data || []) {
    const s = row.service;
    if (!s || s.is_active === false) continue;
    let e = byId.get(s.id);
    if (!e) {
      const aw = Number(s.aw) || 0;
      const durationMin = (s.duration_minutes && s.duration_minutes > 0)
        ? s.duration_minutes
        : Math.round(aw * AW_MINUTES);
      e = {
        id: s.id,
        name: s.name,
        kategorie: s.kategorie || null,
        aw,
        durationMin,
        eterminId: s.etermin_id || null,
        _themen: new Set()
      };
      byId.set(s.id, e);
    }
    const tn = row.question?.topic?.name;
    if (tn) e._themen.add(tn);
  }

  return [...byId.values()].map(({ _themen, ...rest }) => ({
    ...rest,
    themen: [..._themen].sort()
  })).sort((a, b) =>
    (a.kategorie || 'zzz').localeCompare(b.kategorie || 'zzz') || a.name.localeCompare(b.name));
}

/** Kuratierte Checklisten-Leistungen (gecacht). Wirft NIE — bei Fehler []. */
async function getChecklistServices() {
  if (_cache && (Date.now() - _cacheAt) < TTL_MS) return _cache;
  if (!supabase.isConfigured()) return [];
  try {
    const list = await loadFromSupabase();
    _cache = list;
    _cacheAt = Date.now();
    return list;
  } catch (err) {
    console.warn('[checklist-services] load failed:', err.message);
    return _cache || [];
  }
}

function _clearCache() { _cache = null; _cacheAt = 0; }

module.exports = { getChecklistServices, AW_MINUTES, _clearCache };
