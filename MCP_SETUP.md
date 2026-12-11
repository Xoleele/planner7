# Conector MCP de Planner7 (para Claude)

Permite que Claude lea tu agenda y cree, mueva, complete o borre tareas, con la
misma lógica que la app (repeticiones, "solo esta / esta y las siguientes / toda
la serie", orden del día, actividades por palabra clave).

- Dirección del conector: `https://planner7.vercel.app/mcp`
- Inicio de sesión: OAuth 2.1 de Supabase Auth. Claude actúa con **tu** sesión,
  así que Supabase aplica las mismas reglas RLS que la app: solo ve y cambia tus
  propias tareas. No hay clave de servicio ni secretos nuevos.

## Puesta en marcha (una sola vez)

1. **Publicar**: une este cambio a `main`. Vercel lo publica solo.
   Comprueba que `https://planner7.vercel.app/.well-known/oauth-protected-resource`
   muestra un JSON.
2. **Supabase** (panel del proyecto "Planner App"):
   1. *Authentication → URL Configuration*: el **Site URL** debe ser
      `https://planner7.vercel.app`.
   2. *Authentication → OAuth Server*: activa el servidor OAuth 2.1.
   3. En la misma página, **Authorization Path** = `/oauth/consent`.
   4. En la misma página, activa **Dynamic client registration**
      (Claude se registra solo; igual tienes que iniciar sesión y apretar
      "Permitir" para que tenga acceso).
3. **Claude** (claude.ai → *Configuración → Conectores → Agregar conector
   personalizado*):
   - Nombre: `Planner7`
   - URL: `https://planner7.vercel.app/mcp`
   - Conectar → se abre la pantalla de Planner7 → inicia sesión si hace falta →
     **Permitir**.

## Herramientas

| Herramienta | Qué hace |
| --- | --- |
| `list_agenda` | Tareas por día en un rango (hasta 92 días), con repeticiones expandidas. |
| `search_tasks` | Busca por texto en título y notas (incluye Archivados). |
| `list_activities` | Actividades (etiquetas). |
| `create_task` | Crea una tarea, con horario y repetición opcionales. |
| `update_task` | Cambia o mueve una tarea; en repetidas pide día y alcance. |
| `set_task_completed` | Marca o desmarca como hecha. |
| `delete_task` | Borra una tarea, un día de una serie o la serie completa. |

Todas las horas son de Chile (America/Santiago).

## Cosas a saber

- **Recarga la app** para ver lo que cambió Claude: la app no se actualiza sola
  con cambios hechos desde otro lugar. Si editas la misma tarea con datos viejos
  en pantalla, gana lo último que se guardó.
- Si la app cambia una tarea justo mientras Claude la edita, el conector no la
  pisa: responde que la tarea cambió y Claude vuelve a leerla.
- Para revocar el acceso: quita el conector en Claude. En Supabase, el cliente
  aparece en *Authentication → OAuth Apps*.
- Variables de entorno opcionales en Vercel: `PUBLIC_BASE_URL`,
  `SUPABASE_URL`, `SUPABASE_ANON_KEY`. Sin ellas se usan la dirección de la
  petición y los valores públicos de `app-1-core.js`.

## Código

- `api/mcp.js`: servidor MCP (Streamable HTTP, sin estado).
- `api/oauth-protected-resource.js`: metadatos OAuth (RFC 9728).
- `api/_lib/planner-logic.js`: carga funciones de `app-2/3/5/6` con `node:vm`
  y las usa tal cual, así el conector se comporta igual que la app.
- `api/_lib/supabase-rest.js`: lecturas y escrituras con el token del usuario.
- `oauth/consent.html`: pantalla "Permitir / Rechazar".
- Pruebas: `npm run test:mcp` (sin red; Supabase simulado).
