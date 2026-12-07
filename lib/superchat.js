/**
 * Superchat-Integration — nach einer Buchung:
 *   I2  Kontakt per Telefon/E-Mail matchen → anlegen oder Namen ergänzen.
 *   I3  Buchungsdaten als Notiz an die neueste Conversation des Kontakts hängen.
 *
 * FAIL-SOFT: jeder Fehler wird nur geloggt und darf eine Buchung NIE blockieren.
 *
 * API-Fakten (per Live-Introspektion verifiziert):
 *   - Auth-Header: `X-API-KEY`, HTTPS-only, Base `https://api.superchat.com/v1.0`
 *   - Kontakt: { id:"ct_…", first_name, last_name, handles:[{id,type,value}], custom_attributes:[] }
 *   - Telefon wird als E.164 gespeichert (+49…) → Buchungs-Nr. normalisieren.
 *   - Suche: POST /contacts/search  { query:{ value:[{ field, operator:"=", type, value }] } }
 *   - Anlegen: POST /contacts  { handles:[{type,value}], first_name, last_name }  (handles Pflicht)
 *   - Update:  PATCH /contacts/{id}  { first_name, last_name }
 *   - Conversations: GET /contacts/{id}/conversations
 *   - Notiz: POST /conversations/{id}/notes  { content }  (content Pflicht)
 */

const BASE = (process.env.SUPERCHAT_BASE_URL || 'https://api.superchat.com/v1.0').replace(/\/$/, '');

// Custom-Attribute-IDs am Superchat-Kontakt (per Env überschreibbar, falls sie
// sich im Workspace ändern). Bike geht in „Slot 1", Adresse = Home-Anschrift.
const CA = {
  bikeBrand1: process.env.SUPERCHAT_CA_BIKE_BRAND1 || 'ca_lSMV3YHMVMWKvozopPtpk', // Fahrradmarke 1
  bikeModel1: process.env.SUPERCHAT_CA_BIKE_MODEL1 || 'ca_x8KND5nyPmyvLN1Q9TKJB', // Fahrradmodell 1
  bikeBrand2: process.env.SUPERCHAT_CA_BIKE_BRAND2 || 'ca_sphRdNSxa33B9AbT3iIsw', // Fahrradmarke 2
  bikeModel2: process.env.SUPERCHAT_CA_BIKE_MODEL2 || 'ca_53wy2I5FQNMrXE2NBU5Mh', // Fahrradmodell 2
  street:     process.env.SUPERCHAT_CA_STREET      || 'ca_4kjbPuFrhGsm5EHHV0PKd', // Straße (text)
  zip:        process.env.SUPERCHAT_CA_ZIP         || 'ca_v22mnNSyXiXGswsaf0mMf', // PLZ (number!)
  city:       process.env.SUPERCHAT_CA_CITY        || 'ca_rAY7fzQWp6moVR9wLFNtw'  // Ort (text)
};

/** Wert eines Custom-Attributs am Kontakt (per ca-ID) lesen. */
function caValue(contact, id) {
  return (contact?.custom_attributes || []).find(a => a.id === id)?.value ?? null;
}

/**
 * 2-Slot-Logik fürs Fahrrad: gleiche Marke+Modell wie ein belegter Slot → dieser
 * Slot (Refresh); sonst der erste leere Slot; sind beide belegt & anders → Slot 1
 * (jüngstes Rad). Gibt 1 oder 2 zurück.
 */
function pickBikeSlot(contact, brand, model) {
  const n = s => String(s || '').trim().toLowerCase();
  const b1 = n(caValue(contact, CA.bikeBrand1)), m1 = n(caValue(contact, CA.bikeModel1));
  const b2 = n(caValue(contact, CA.bikeBrand2)), m2 = n(caValue(contact, CA.bikeModel2));
  const nb = n(brand), nm = n(model);
  if (b1 === nb && m1 === nm) return 1;
  if (b2 === nb && m2 === nm) return 2;
  if (!b1 && !m1) return 1;
  if (!b2 && !m2) return 2;
  return 1;
}

function apiKey()      { return process.env.SUPERCHAT_API_KEY; }
function isConfigured(){ return !!apiKey(); }

async function scFetch(path, { method = 'GET', body } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'X-API-KEY': apiKey(), 'Content-Type': 'application/json', accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { /* leerer/kein JSON-Body */ }
  if (!r.ok) {
    const msg = json?.errors?.map(e => e.title).filter(Boolean).join('; ') || `HTTP ${r.status}`;
    throw new Error(`${method} ${path}: ${msg}`);
  }
  return json;
}

/** Deutsche Telefonnummer → E.164 (+49…), best effort. Gibt null bei leer. */
function toE164(phone) {
  let p = String(phone || '').replace(/[\s\-()/.]/g, '');
  if (!p) return null;
  if (p.startsWith('+'))  return p;
  if (p.startsWith('00')) return '+' + p.slice(2);
  if (p.startsWith('0'))  return '+49' + p.slice(1);
  return '+49' + p;
}

/** Ein Handle exakt suchen. Liefert den ersten Kontakt oder null. */
async function searchByHandle(type, value) {
  if (!value) return null;
  const res = await scFetch('/contacts/search?limit=5', {
    method: 'POST',
    body: { query: { value: [{ field: type, operator: '=', type, value }] } }
  });
  return (res?.results || [])[0] || null;
}

function normEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return e.includes('@') ? e : null;
}

/**
 * Handle-Liste aus Buchungsdaten. In Superchat heißt der E-Mail-Handle-Typ
 * `mail` (nicht `email`); Telefon wird als E.164 gespeichert.
 */
function buildHandles({ email, phone }) {
  const h = [];
  const e164 = toE164(phone);
  const mail = normEmail(email);
  if (e164) h.push({ type: 'phone', value: e164 });
  if (mail) h.push({ type: 'mail',  value: mail });
  return h;
}

/** Kontakt per Telefon (E.164) zuerst, dann E-Mail (`mail`) suchen. */
async function findContact({ email, phone }) {
  const e164 = toE164(phone);
  const mail = normEmail(email);
  const tries = [];
  if (e164) tries.push(['phone', e164]);
  if (mail) tries.push(['mail',  mail]);
  for (const [type, value] of tries) {
    try { const c = await searchByHandle(type, value); if (c) return c; }
    catch (err) { console.warn(`[superchat] search ${type}:`, err.message); }
  }
  return null;
}

async function createContact({ firstName, lastName, email, phone }) {
  const handles = buildHandles({ email, phone });
  if (!handles.length) throw new Error('createContact: weder Telefon noch E-Mail vorhanden');
  return scFetch('/contacts', { method: 'POST', body: {
    first_name: firstName || undefined,
    last_name:  lastName  || undefined,
    handles
  }});
}

async function updateContactNames(id, { firstName, lastName }) {
  const patch = {};
  if (firstName) patch.first_name = firstName;
  if (lastName)  patch.last_name  = lastName;
  if (!Object.keys(patch).length) return null;
  return scFetch(`/contacts/${id}`, { method: 'PATCH', body: patch });
}

async function getContact(id) {
  return scFetch(`/contacts/${id}`);
}

/** Custom-Attribute setzen. list = [{id, value}]; leere Werte werden ausgelassen. */
async function updateCustomAttributes(contactId, list) {
  const attrs = (list || []).filter(a => a && a.id && a.value != null && a.value !== '');
  if (!attrs.length) return null;
  return scFetch(`/contacts/${contactId}`, { method: 'PATCH', body: { custom_attributes: attrs } });
}

async function latestConversationId(contactId) {
  const res = await scFetch(`/contacts/${contactId}/conversations?limit=1`);
  return (res?.results || [])[0]?.id || null;
}

async function addNote(conversationId, content) {
  return scFetch(`/conversations/${conversationId}/notes`, { method: 'POST', body: { content } });
}

/** Nur für Tests: Kontakt löschen. */
async function deleteContact(id) {
  return scFetch(`/contacts/${id}`, { method: 'DELETE' });
}

/**
 * Haupt-Einstieg nach einer Buchung. Fail-soft — wirft NIE.
 * @param {{firstName,lastName,email,phone,noteContent}} data
 * @returns {Promise<object>} kurzer Status (für Logs)
 */
async function syncBooking(data = {}) {
  if (!isConfigured()) return { skipped: true, reason: 'SUPERCHAT_API_KEY not set' };
  const { firstName, lastName, email, phone, noteContent,
          bikeBrand, bikeModel, street, zip, city } = data;
  try {
    let contact = await findContact({ email, phone });
    let action;
    if (contact) {
      action = 'matched';
      // Nur ergänzen, was fehlt — Bestandskontakt nicht überschreiben.
      const patch = {};
      if (!contact.first_name && firstName) patch.firstName = firstName;
      if (!contact.last_name  && lastName)  patch.lastName  = lastName;
      if (Object.keys(patch).length) { await updateContactNames(contact.id, patch); action = 'updated'; }
    } else {
      contact = await createContact({ firstName, lastName, email, phone });
      action = 'created';
    }

    // Custom-Attribute: Fahrrad (2-Slot-Logik) + Home-Adresse. PLZ ist number-Feld.
    if (contact?.id) {
      const attrs = [];
      if (bikeBrand || bikeModel) {
        // Frischen Kontakt lesen, um die belegten Slots korrekt zu erkennen.
        const fresh = await getContact(contact.id).catch(() => contact);
        const slot = pickBikeSlot(fresh, bikeBrand, bikeModel);
        attrs.push({ id: slot === 1 ? CA.bikeBrand1 : CA.bikeBrand2, value: bikeBrand });
        attrs.push({ id: slot === 1 ? CA.bikeModel1 : CA.bikeModel2, value: bikeModel });
      }
      const zipNum = (zip != null && String(zip).trim() !== '' && Number.isFinite(Number(zip)))
        ? Number(zip) : null;
      attrs.push({ id: CA.street, value: street });
      attrs.push({ id: CA.zip,    value: zipNum });
      attrs.push({ id: CA.city,   value: city });
      await updateCustomAttributes(contact.id, attrs)
        .catch(err => console.warn('[superchat] custom-attrs:', err.message));
    }

    // I3: Notiz an die neueste Conversation (falls der Kontakt eine hat).
    let note = 'skipped';
    if (noteContent && contact?.id) {
      const convId = await latestConversationId(contact.id);
      if (convId) { await addNote(convId, noteContent); note = 'added'; }
      else note = 'no-conversation';
    }
    const result = { contactId: contact?.id, action, note };
    console.log('[superchat] syncBooking:', JSON.stringify(result));
    return result;
  } catch (err) {
    console.warn('[superchat] syncBooking failed:', err.message);
    return { error: err.message };
  }
}

module.exports = {
  isConfigured, toE164, findContact, searchByHandle,
  createContact, updateContactNames, getContact, updateCustomAttributes, latestConversationId, addNote,
  deleteContact, syncBooking
};
