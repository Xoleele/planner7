// ─── Acceso a Supabase para el conector MCP ─────────────────────────────────
// Todas las llamadas usan el token del usuario que autorizó a Claude (OAuth de
// Supabase Auth). No hay clave de servicio: Supabase aplica las mismas reglas
// RLS que a la app, así que solo se pueden leer y cambiar las filas propias.
// Además, cada consulta filtra por user_id de forma explícita.
const fs = require('node:fs');
const path = require('node:path');

// URL y anon key públicas del proyecto: se toman de las variables de entorno o,
// si no están, de app-1-core.js (las mismas que usa la app en el navegador).
let config = null;
function getConfig() {
  if (config) return config;
  let url = process.env.SUPABASE_URL;
  let anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    const candidates = [path.join(__dirname, '..', '..', 'app-1-core.js'), path.join(process.cwd(), 'app-1-core.js')];
    const file = candidates.find(f => fs.existsSync(f));
    const source = file ? fs.readFileSync(file, 'utf8') : '';
    url ||= (source.match(/const SUPABASE_URL = '([^']+)'/) || [])[1];
    anonKey ||= (source.match(/const SUPABASE_ANON_KEY = '([^']+)'/) || [])[1];
  }
  if (!url || !anonKey) throw new Error('Falta SUPABASE_URL o SUPABASE_ANON_KEY.');
  config = { url: url.replace(/\/$/, ''), anonKey };
  return config;
}

class SupabaseError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
class ConflictError extends Error {}

async function request(token, method, pathAndQuery, { body, prefer } = {}) {
  const { url, anonKey } = getConfig();
  const headers = {
    apikey: anonKey,
    Authorization: `Bearer ${token}`,
    Accept: 'application/json'
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(url + pathAndQuery, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const message = (data && (data.message || data.msg || data.error_description || data.error)) || `HTTP ${res.status}`;
    throw new SupabaseError(String(message), res.status);
  }
  return data;
}

// Verifica el token con Supabase Auth y devuelve el usuario. Se guarda un
// minuto en memoria para no consultarlo en cada llamada de un mismo turno.
const userCache = new Map();
async function getUser(token) {
  const cached = userCache.get(token);
  if (cached && cached.expires > Date.now()) return cached.user;
  let user = null;
  try {
    user = await request(token, 'GET', '/auth/v1/user');
  } catch (err) {
    if (err instanceof SupabaseError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
  if (!user || !user.id) return null;
  if (userCache.size > 500) userCache.clear();
  userCache.set(token, { user, expires: Date.now() + 60 * 1000 });
  return user;
}

const PAGE_SIZE = 1000;
const enc = encodeURIComponent;

// Lee todas las tareas del usuario (paginado, igual que fetchAllUserTaskRows).
async function loadTaskRows(token, userId) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await request(token, 'GET',
      `/rest/v1/tasks?select=id,data,updated_at&user_id=eq.${enc(userId)}&order=id.asc&limit=${PAGE_SIZE}&offset=${offset}`);
    rows.push(...(page || []));
    if (!page || page.length < PAGE_SIZE) break;
  }
  return rows;
}

async function loadUserData(token, userId) {
  const rows = await request(token, 'GET', `/rest/v1/user_data?select=tags,preferences&user_id=eq.${enc(userId)}`);
  const row = (rows && rows[0]) || {};
  return {
    tags: Array.isArray(row.tags) && row.tags.length ? row.tags : [{ id: 'default', name: 'Por defecto' }],
    preferences: row.preferences && typeof row.preferences === 'object' ? row.preferences : {}
  };
}

// Guarda un diff de tareas. Cada fila existente se escribe solo si nadie la
// cambió desde que se leyó (se compara updated_at); si la app la modificó entre
// medio, se detiene con ConflictError antes de tocar nada importante.
// Orden: cambios de contenido y borrados → filas nuevas → cambios de orden.
async function saveTaskDiff(token, userId, diff, updatedAtById) {
  const rowFilter = id => `id=eq.${enc(id)}&user_id=eq.${enc(userId)}&updated_at=eq.${enc(updatedAtById.get(id))}`;
  for (const { task } of diff.updates.filter(u => !u.cosmetic)) {
    const result = await request(token, 'PATCH', `/rest/v1/tasks?${rowFilter(task.id)}`,
      { body: { data: task }, prefer: 'return=representation' });
    if (!Array.isArray(result) || result.length === 0) {
      throw new ConflictError('La tarea cambió en la app mientras tanto. Vuelve a leer la agenda e inténtalo de nuevo.');
    }
  }
  for (const id of diff.deletes) {
    const result = await request(token, 'DELETE', `/rest/v1/tasks?${rowFilter(id)}`, { prefer: 'return=representation' });
    if (!Array.isArray(result) || result.length === 0) {
      throw new ConflictError('La tarea cambió en la app mientras tanto. Vuelve a leer la agenda e inténtalo de nuevo.');
    }
  }
  if (diff.inserts.length > 0) {
    await request(token, 'POST', '/rest/v1/tasks',
      { body: diff.inserts.map(task => ({ id: task.id, user_id: userId, data: task })), prefer: 'return=minimal' });
  }
  // El orden dentro del día es secundario: si otra fila cambió, se deja como está.
  for (const { task } of diff.updates.filter(u => u.cosmetic)) {
    await request(token, 'PATCH', `/rest/v1/tasks?${rowFilter(task.id)}`, { body: { data: task }, prefer: 'return=minimal' });
  }
}

module.exports = { getConfig, getUser, loadTaskRows, loadUserData, saveTaskDiff, SupabaseError, ConflictError };
