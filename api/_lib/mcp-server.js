// ─── Herramientas MCP de Planner 7 ──────────────────────────────────────────
// Cada llamada lee las tareas del usuario, aplica la operación con la lógica de
// la app (planner-logic.js) y guarda solo las filas que cambiaron.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const logic = require('./planner-logic.js');
const db = require('./supabase-rest.js');

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fecha YYYY-MM-DD (hora de Chile, America/Santiago).');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe('Hora HH:MM en formato 24 h, hora de Chile.');
const scope = z.enum(['only-this', 'following', 'all']);

const recurrenceSchema = z.object({
  unit: z.enum(['weekly', 'monthly', 'yearly']).default('weekly'),
  interval: z.number().int().min(1).default(1).describe('Cada cuántas semanas/meses/años.'),
  days: z.array(z.number().int().min(1).max(7)).optional().describe('Solo semanal: días 1 = lunes … 7 = domingo.'),
  end_type: z.enum(['never', 'date', 'count']).default('never'),
  end_date: date.optional().describe('Último día, si end_type = date.'),
  end_count: z.number().int().min(1).optional().describe('Cantidad de repeticiones, si end_type = count.')
}).describe('Repetición, con las mismas opciones que el editor de la app.');

function asResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
}
function asError(err) {
  const known = err instanceof logic.PlannerError || err instanceof db.ConflictError;
  const message = known ? err.message : `No se pudo completar la operación (${err.message}).`;
  if (!known) console.error('[mcp] error', err);
  return { content: [{ type: 'text', text: message }], isError: true };
}

// Lee el estado del usuario. `tasks` es una copia que la operación puede mutar.
async function loadState(auth, { withUserData = true } = {}) {
  const [rows, userData] = await Promise.all([
    db.loadTaskRows(auth.token, auth.user.id),
    withUserData ? db.loadUserData(auth.token, auth.user.id) : Promise.resolve({ tags: [], preferences: {} })
  ]);
  const originalById = new Map();
  const updatedAtById = new Map();
  for (const row of rows) {
    if (!row || !row.data || !row.id) continue;
    // La app usa data.id como identificador; la fila y el objeto siempre coinciden.
    originalById.set(row.id, row.data);
    updatedAtById.set(row.id, row.updated_at);
  }
  return {
    originalById,
    updatedAtById,
    state: { tasks: structuredClone([...originalById.values()]), tags: userData.tags, preferences: userData.preferences }
  };
}

async function runWrite(auth, operation, input) {
  const { originalById, updatedAtById, state } = await loadState(auth);
  const { tasks, result } = await operation(state, input);
  const diff = logic.diffTasks(originalById, tasks);
  await db.saveTaskDiff(auth.token, auth.user.id, diff, updatedAtById);
  return result;
}

function buildServer(auth) {
  const server = new McpServer({ name: 'planner7', version: '1.0.0' }, {
    instructions: [
      'Agenda personal de Planner 7 del usuario. Las fechas y horas están en hora de Chile (America/Santiago).',
      'Antes de cambiar o borrar una tarea, léela con list_agenda o search_tasks para tener su task_id.',
      'Las tareas que se repiten aparecen una vez por día; para cambiar o borrar una ocurrencia indica occurrence_date y scope.',
      'Pide confirmación al usuario antes de borrar tareas o de cambiar una serie completa.'
    ].join(' ')
  });

  server.registerTool('list_agenda', {
    title: 'Ver agenda',
    description: 'Lista las tareas de cada día entre from y to (máximo 92 días), en el mismo orden que el planner. Expande las tareas que se repiten. Devuelve también la fecha de hoy.',
    inputSchema: {
      from: date.optional().describe('Primer día. Si falta, hoy.'),
      to: date.optional().describe('Último día (incluido). Si falta, igual a from.'),
      include_completed: z.boolean().default(true)
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ from, to, include_completed }) => {
    try {
      const { state } = await loadState(auth);
      const start = from || logic.nowInPlannerZone().date;
      return asResult(logic.listAgenda(state, { from: start, to: to || start, includeCompleted: include_completed }));
    } catch (err) { return asError(err); }
  });

  server.registerTool('search_tasks', {
    title: 'Buscar tareas',
    description: 'Busca tareas por texto en el título o la descripción (sin distinguir mayúsculas ni acentos). Incluye tareas archivadas y muestra las más recientes primero.',
    inputSchema: {
      query: z.string().min(1),
      include_archived: z.boolean().default(true),
      limit: z.number().int().min(1).max(100).default(30)
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ query, include_archived, limit }) => {
    try {
      const { state } = await loadState(auth);
      return asResult(logic.searchTasks(state, { query, includeArchived: include_archived, limit }));
    } catch (err) { return asError(err); }
  });

  server.registerTool('list_activities', {
    title: 'Ver actividades',
    description: 'Lista las actividades (etiquetas) del usuario, con su id y nombre.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => {
    try {
      const { tags } = await db.loadUserData(auth.token, auth.user.id);
      return asResult({ activities: tags.map(t => ({ id: t.id, name: t.name, hidden: t.visible === false })) });
    } catch (err) { return asError(err); }
  });

  server.registerTool('create_task', {
    title: 'Crear tarea',
    description: 'Crea una tarea en el calendario. Con dos de start_time, end_time y duration_min se calcula el tercero. Si no se indica actividad, se elige por las palabras clave del título, como en la app.',
    inputSchema: {
      date,
      title: z.string().min(1),
      description: z.string().optional(),
      start_time: time.optional(),
      end_time: time.optional(),
      duration_min: z.number().int().min(1).optional(),
      activity: z.string().optional().describe('Id o nombre de la actividad (ver list_activities).'),
      recurrence: recurrenceSchema.optional()
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async input => {
    try {
      return asResult({ created: await runWrite(auth, logic.createTask, input) });
    } catch (err) { return asError(err); }
  });

  server.registerTool('update_task', {
    title: 'Cambiar o mover tarea',
    description: [
      'Cambia una tarea: título, descripción, día, horario, actividad o repetición. Solo se modifican los campos indicados; null borra una hora.',
      'Si solo se cambia start_time de una tarea con inicio y fin, el fin se corre para mantener la duración.',
      'Para tareas que se repiten son obligatorios occurrence_date y scope:',
      'only-this cambia solo ese día (con date se mueve a otro día);',
      'following cambia ese día y los siguientes (divide la serie, como en la app);',
      'all cambia toda la serie (date pasa a ser el inicio de la serie).'
    ].join(' '),
    inputSchema: {
      task_id: z.string(),
      occurrence_date: date.optional().describe('Día de la ocurrencia, para tareas que se repiten.'),
      scope: scope.optional(),
      date: date.optional().describe('Nuevo día.'),
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      start_time: time.nullable().optional(),
      end_time: time.nullable().optional(),
      duration_min: z.number().int().min(1).nullable().optional(),
      activity: z.string().optional().describe('Id o nombre de la actividad.'),
      recurrence: recurrenceSchema.nullable().optional().describe('Nueva repetición; null la quita.')
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async input => {
    try {
      return asResult({ updated: await runWrite(auth, logic.updateTask, input) });
    } catch (err) { return asError(err); }
  });

  server.registerTool('set_task_completed', {
    title: 'Marcar tarea como hecha',
    description: 'Marca o desmarca una tarea como completada, igual que el check de la app. En tareas que se repiten, indica occurrence_date.',
    inputSchema: {
      task_id: z.string(),
      occurrence_date: date.optional(),
      completed: z.boolean().default(true)
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async input => {
    try {
      return asResult({ task: await runWrite(auth, logic.setTaskCompleted, input) });
    } catch (err) { return asError(err); }
  });

  server.registerTool('delete_task', {
    title: 'Borrar tarea',
    description: 'Borra una tarea. Confirma con el usuario antes de usarla. En tareas que se repiten, indica occurrence_date y scope: only-this borra solo ese día; all borra la serie completa.',
    inputSchema: {
      task_id: z.string(),
      occurrence_date: date.optional(),
      scope: z.enum(['only-this', 'all']).optional()
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }, async input => {
    try {
      return asResult(await runWrite(auth, logic.deleteTask, input));
    } catch (err) { return asError(err); }
  });

  return server;
}

module.exports = { buildServer };
