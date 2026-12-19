const test = require('node:test');
const assert = require('node:assert');
const { authUserExists } = require('../routes/api-auth');

function withEnv(fn) {
  return async () => {
    const prev = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, fetch: global.fetch };
    process.env.SUPABASE_URL = 'https://x.supabase.co/';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
    try { await fn(); } finally {
      process.env.SUPABASE_URL = prev.url; process.env.SUPABASE_SERVICE_ROLE_KEY = prev.key; global.fetch = prev.fetch;
      if (prev.url === undefined) delete process.env.SUPABASE_URL;
      if (prev.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  };
}

test('authUserExists: exakter Treffer trotz ILIKE-Suche', withEnv(async () => {
  let called = '';
  global.fetch = async (u) => { called = u; return { ok: true, json: async () => ({ users: [{ email: 'Anna@Example.de' }, { email: 'xanna@example.de' }] }) }; };
  assert.equal(await authUserExists('anna@example.de'), true);
  assert.match(called, /^https:\/\/x\.supabase\.co\/auth\/v1\/admin\/users\?per_page=50&filter=anna%40example\.de$/);
  global.fetch = async () => ({ ok: true, json: async () => ({ users: [{ email: 'xanna@example.de' }] }) });
  assert.equal(await authUserExists('anna@example.de'), false);
}));

test('authUserExists: Fehler → false (Link geht wie bisher raus)', withEnv(async () => {
  global.fetch = async () => ({ ok: false, status: 500 });
  assert.equal(await authUserExists('a@b.de'), false);
  global.fetch = async () => { throw new Error('netz'); };
  assert.equal(await authUserExists('a@b.de'), false);
}));
