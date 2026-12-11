// ─── Servidor MCP de Planner 7 (Streamable HTTP, sin estado) ─────────────────
// Se publica en /mcp (ver vercel.json). Cada petición debe traer el token OAuth
// que Supabase Auth entregó a Claude; sin token se responde 401 con la
// dirección de los metadatos para que Claude inicie el inicio de sesión.
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { buildServer } = require('./_lib/mcp-server.js');
const { getUser } = require('./_lib/supabase-rest.js');
const { getBaseUrl, setCors, sendJson } = require('./_lib/http.js');

function unauthorized(req, res, description) {
  const metadata = `${getBaseUrl(req)}/.well-known/oauth-protected-resource`;
  const params = [`resource_metadata="${metadata}"`];
  if (description) params.unshift('error="invalid_token"', `error_description="${description}"`);
  sendJson(res, 401, { error: description ? 'invalid_token' : 'unauthorized', error_description: description || 'Falta iniciar sesión.' },
    { 'WWW-Authenticate': `Bearer ${params.join(', ')}` });
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!match) return unauthorized(req, res);
  const token = match[1].trim();

  let user;
  try {
    user = await getUser(token);
  } catch (err) {
    console.error('[mcp] no se pudo verificar el token', err);
    return sendJson(res, 503, { error: 'auth_unavailable', error_description: 'No se pudo verificar la sesión con Supabase.' });
  }
  if (!user) return unauthorized(req, res, 'La sesión expiró o no es válida.');

  // Sin estado: no hay flujo SSE abierto ni sesiones que cerrar.
  if (req.method !== 'POST') {
    return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Método no permitido.' }, id: null }, { Allow: 'POST, OPTIONS' });
  }

  const server = buildServer({ token, user });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] error', err);
    if (!res.headersSent) sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Error interno.' }, id: null });
  }
};
