// Metadatos OAuth del conector (RFC 9728): le dicen a Claude que el servidor de
// autorización es Supabase Auth del proyecto de Planner 7.
// Se sirve en /.well-known/oauth-protected-resource (ver vercel.json).
const { getConfig } = require('./_lib/supabase-rest.js');
const { getBaseUrl, setCors, sendJson } = require('./_lib/http.js');

module.exports = (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  const base = getBaseUrl(req);
  sendJson(res, 200, {
    resource: `${base}/mcp`,
    authorization_servers: [`${getConfig().url}/auth/v1`],
    bearer_methods_supported: ['header'],
    resource_name: 'Planner 7'
  }, { 'Cache-Control': 'public, max-age=300' });
};
