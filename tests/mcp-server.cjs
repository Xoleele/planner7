// node tests/mcp-server.cjs — servidor MCP completo contra un Supabase simulado.
// No usa la red: las llamadas a Supabase se responden en memoria.
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_ANON_KEY = 'anon-test';
process.env.PUBLIC_BASE_URL = 'https://planner.test';

const USER = { id: '11111111-1111-1111-1111-111111111111', email: 'jorge@example.com' };
const TOKEN = 'token-valido';

// ─── Supabase simulado ──────────────────────────────────────────────────────
let clock = 0;
const stamp = () => `2026-12-11T12:00:00.${String(++clock).padStart(6, '0')}+00:00`;
const db = new Map();
const calls = [];
function seed() {
  db.clear();
  const put = data => db.set(data.id, { id: data.id, user_id: USER.id, data, updated_at: stamp() });
  put({ id: 'meet', title: 'Reunión con Ana', description: '', tagId: 'default', date: '2026-12-09', startTime: '10:00',
    endTime: '11:00', duration: 60, position: 0, completed: false });
  put({ id: 'gym', title: 'Gym', description: '', tagId: 'default', date: '2026-12-07', startTime: '07:00', endTime: '08:00',
    duration: 60, position: 10,
    recurrence: { enabled: true, unit: 'weekly', interval: 1, weeksInterval: 1, days: [1, 3, 5], endType: 'never',
      endDate: null, endCount: null, exceptions: [] } });
  // Fila de otra persona: nunca debe aparecer ni cambiarse.
  db.set('ajena', { id: 'ajena', user_id: 'otra', data: { id: 'ajena', title: 'Ajena', date: '2026-12-09' }, updated_at: stamp() });
}

function reply(status, body) {
  return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const realFetch = global.fetch;
global.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.origin !== 'https://supabase.test') return realFetch(input, init);
  const method = init.method || 'GET';
  const auth = init.headers.Authorization;
  assert.equal(init.headers.apikey, 'anon-test');
  calls.push({ method, path: url.pathname, query: url.search });
  if (auth !== `Bearer ${TOKEN}`) return reply(401, { message: 'invalid JWT' });
  const q = Object.fromEntries(url.searchParams);
  if (url.pathname === '/auth/v1/user') return reply(200, USER);
  if (url.pathname === '/rest/v1/user_data') {
    return reply(200, [{ tags: [{ id: 'default', name: 'Por defecto' }, { id: 'sport', name: 'Deporte', keywords: ['correr'] }], preferences: {} }]);
  }
  if (url.pathname !== '/rest/v1/tasks') return reply(404, { message: 'not found' });
  const userId = (q.user_id || '').replace(/^eq\./, '');
  const matches = row => row.user_id === userId &&
    (!q.id || row.id === q.id.replace(/^eq\./, '')) &&
    (!q.updated_at || row.updated_at === q.updated_at.replace(/^eq\./, ''));
  if (method === 'GET') {
    const rows = [...db.values()].filter(matches).sort((a, b) => a.id.localeCompare(b.id));
    const offset = Number(q.offset || 0);
    return reply(200, rows.slice(offset, offset + Number(q.limit || 1000)).map(r => ({ id: r.id, data: r.data, updated_at: r.updated_at })));
  }
  if (method === 'PATCH') {
    const body = JSON.parse(init.body);
    const rows = [...db.values()].filter(matches);
    for (const row of rows) { row.data = body.data; row.updated_at = stamp(); }
    return reply(200, rows);
  }
  if (method === 'DELETE') {
    const rows = [...db.values()].filter(matches);
    for (const row of rows) db.delete(row.id);
    return reply(200, rows);
  }
  if (method === 'POST') {
    for (const row of JSON.parse(init.body)) {
      assert.equal(row.user_id, USER.id);
      db.set(row.id, { ...row, updated_at: stamp() });
    }
    return reply(201);
  }
  return reply(405, {});
};

// ─── Servidor HTTP local (como Vercel: req.body ya viene parseado) ───────────
const handler = require('../api/mcp.js');
const metadataHandler = require('../api/oauth-protected-resource.js');
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    req.body = raw ? JSON.parse(raw) : undefined;
    if (req.url.startsWith('/.well-known/oauth-protected-resource')) return metadataHandler(req, res);
    return handler(req, res);
  });
});

let base;
let rpcId = 0;
async function rpc(method, params, token = TOKEN) {
  const res = await realFetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}
async function tool(name, args) {
  const { status, body } = await rpc('tools/call', { name, arguments: args });
  assert.equal(status, 200, JSON.stringify(body));
  const result = body.result;
  return { ...result, data: result.isError ? null : JSON.parse(result.content[0].text) };
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  seed();
  try {
    // Sin token: 401 con la dirección de los metadatos OAuth.
    const anon = await rpc('tools/list', {}, null);
    assert.equal(anon.status, 401);
    assert.match(anon.headers.get('www-authenticate'), /resource_metadata="https:\/\/planner\.test\/\.well-known\/oauth-protected-resource"/);
    const bad = await rpc('tools/list', {}, 'token-falso');
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get('www-authenticate'), /invalid_token/);

    const meta = await (await realFetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(meta.resource, 'https://planner.test/mcp');
    assert.deepEqual(meta.authorization_servers, ['https://supabase.test/auth/v1']);

    // Inicio y lista de herramientas.
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, 'planner7');
    const list = await rpc('tools/list', {});
    const names = list.body.result.tools.map(t => t.name).sort();
    assert.deepEqual(names, ['create_task', 'delete_task', 'list_activities', 'list_agenda', 'search_tasks', 'set_task_completed', 'update_task']);
    const del = list.body.result.tools.find(t => t.name === 'delete_task');
    assert.equal(del.annotations.destructiveHint, true);
    assert.equal(list.body.result.tools.find(t => t.name === 'list_agenda').annotations.readOnlyHint, true);

    // Lectura: solo las tareas propias.
    const agenda = await tool('list_agenda', { from: '2026-12-07', to: '2026-12-09' });
    assert.deepEqual(agenda.data.days.map(d => d.tasks.map(t => t.task_id)), [['gym'], [], ['gym', 'meet']]);
    const acts = await tool('list_activities', {});
    assert.deepEqual(acts.data.activities.map(a => a.name), ['Por defecto', 'Deporte']);
    const writesBefore = calls.filter(c => c.method !== 'GET').length;
    assert.equal(writesBefore, 0, 'leer no escribe nada');

    // Crear: una sola fila nueva, con el user_id del token.
    const created = await tool('create_task', { date: '2026-12-10', title: 'Correr', start_time: '19:00', duration_min: 30 });
    assert.equal(created.data.created.end_time, '19:30');
    assert.equal(created.data.created.activity, 'Deporte');
    assert.equal(db.get(created.data.created.task_id).user_id, USER.id);

    // Mover una ocurrencia: excepción en la serie + tarea nueva.
    calls.length = 0;
    const moved = await tool('update_task', { task_id: 'gym', occurrence_date: '2026-12-09', scope: 'only-this', start_time: '18:00' });
    assert.equal(moved.data.updated.start_time, '18:00');
    assert.deepEqual(db.get('gym').data.recurrence.exceptions, ['2026-12-09']);
    assert.ok(db.get(moved.data.updated.task_id));
    assert.ok(calls.every(c => c.method === 'GET' || !c.query.includes('ajena')));

    // Completar.
    await tool('set_task_completed', { task_id: 'meet', completed: true });
    assert.equal(db.get('meet').data.completed, true);

    // Errores de uso: mensaje claro, sin escribir.
    const missing = await tool('update_task', { task_id: 'gym', title: 'x' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /scope/);

    // Conflicto: la app cambió la fila entre la lectura y la escritura.
    const originalFetch = global.fetch;
    global.fetch = async (input, init = {}) => {
      if ((init.method || 'GET') === 'PATCH') db.get('meet').updated_at = stamp();
      return originalFetch(input, init);
    };
    const conflict = await tool('update_task', { task_id: 'meet', title: 'Reunión movida' });
    global.fetch = originalFetch;
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /cambió en la app/);
    assert.equal(db.get('meet').data.title, 'Reunión con Ana');

    // Borrar.
    await tool('delete_task', { task_id: 'meet' });
    assert.equal(db.has('meet'), false);
    assert.equal(db.get('ajena').data.title, 'Ajena', 'la fila ajena sigue igual');

    // GET no se admite (servidor sin estado).
    const get = await realFetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(get.status, 405);

    console.log('mcp-server: OK');
  } finally {
    server.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
