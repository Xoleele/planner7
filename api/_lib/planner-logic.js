// ─── Lógica de tareas para el conector MCP ───────────────────────────────────
// El servidor NO reimplementa las reglas de la app: carga las mismas funciones
// de app-2-calendario.js, app-3-tareas.js, app-5-etiquetas.js y
// app-6-herramientas.js (repeticiones, orden del día, edición por alcance,
// completado, actividades por palabra clave) y las ejecuta en un contexto
// aislado (node:vm), igual que hacen las pruebas de tests/*.cjs.
// Si una de esas funciones cambia de nombre, el servidor falla al arrancar en
// vez de comportarse distinto a la app (ver tests/mcp-logic.cjs).
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TIME_ZONE = 'America/Santiago';

// Funciones de la app que usa el servidor, por archivo.
const APP_FUNCTIONS = {
  'app-2-calendario.js': [
    'getMondayOf', 'addDays', 'formatDate', 'getAppDayIndex',
    'getEffectivePosition', 'setEffectivePosition', 'sortDayTasks', 'autoSortTimedTasksInGroup',
    'hasEarlierRecurringOccurrence', 'prepareRecurringSplit', 'matchesRecurrenceRulePattern',
    'checkTaskOccurrence', 'countOccurrencesInRange', 'adjustPositionForModifiedTime',
    'getTaskTimeRange', 'getTaskDurationMinutes', 'hhmmToMinutes'
  ],
  'app-3-tareas.js': ['applyTaskChanges', 'applyPendingCompleteState', 'diffStartEndMinutes', 'wrapMinutesToHHMM'],
  'app-5-etiquetas.js': ['normalizeForKeyword', 'findTagByKeywordsInText'],
  'app-6-herramientas.js': ['toggleTaskCompletion']
};
// Variables de configuración de la app que esas funciones leen.
const APP_SETTINGS = {
  'app-2-calendario.js': ['AUTO_SORT_TIMED_TASKS'],
  'app-1-core.js': ['ASK_END_TIME_CONFLICT']
};

function findAppFile(name) {
  const candidates = [
    path.join(__dirname, '..', '..', name),
    path.join(process.cwd(), name)
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  throw new Error(`No se encontró ${name} junto al servidor (revisa includeFiles en vercel.json).`);
}

function extractFunction(source, name, file) {
  const re = new RegExp(`^(async )?function ${name}\\(`, 'm');
  const match = re.exec(source);
  if (!match) throw new Error(`No se encontró la función ${name} en ${file}.`);
  const end = source.indexOf('\n}', match.index);
  if (end === -1) throw new Error(`No se pudo leer la función ${name} en ${file}.`);
  return source.slice(match.index, end + 2);
}

function extractSetting(source, name, file) {
  const re = new RegExp(`^(?:let|const|var) ${name} = ([^;\\n]+);`, 'm');
  const match = re.exec(source);
  if (!match) throw new Error(`No se encontró la variable ${name} en ${file}.`);
  return `var ${name} = ${match[1]};`;
}

let compiledScript = null;
function getAppScript() {
  if (compiledScript) return compiledScript;
  const parts = [];
  const sources = {};
  const read = file => (sources[file] ||= fs.readFileSync(findAppFile(file), 'utf8'));
  for (const [file, names] of Object.entries(APP_SETTINGS)) {
    for (const name of names) parts.push(extractSetting(read(file), name, file));
  }
  for (const [file, names] of Object.entries(APP_FUNCTIONS)) {
    for (const name of names) parts.push(extractFunction(read(file), name, file));
  }
  compiledScript = new vm.Script(parts.join('\n\n'), { filename: 'planner7-app-logic.js' });
  return compiledScript;
}

// Fecha y hora actuales en la zona horaria de la app.
function nowInPlannerZone(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

// Crea un contexto con las funciones de la app trabajando sobre `tasks` y `tags`.
// Todo lo que en la app dibuja la pantalla o sincroniza con Supabase queda
// como no-op: el servidor guarda después, con un diff fila por fila.
function createAppContext({ tasks, tags = [], preferences = {} }) {
  const ctx = vm.createContext({
    tasks,
    tags,
    console,
    structuredClone,
    pendingCompleteState: null,
    autoSetEndTimeOnComplete: preferences && preferences.autoSetEndTimeOnComplete === true,
    pushToUndoStack() {},
    saveTasksToStorage() {},
    renderWeeklyCalendar() {},
    renderBriefcaseTasks() {},
    isMobile: () => false,
    currentTimeHHMM: () => nowInPlannerZone().time,
    askEndTimeConflict: async () => 'keep',
    getArchiveListOfTask: () => null,
    getArchivedTasksOfList: () => ctx.tasks.filter(t => !t.date)
  });
  getAppScript().runInContext(ctx);
  return ctx;
}

// ─── Validación y utilidades ─────────────────────────────────────────────────
class PlannerError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function assertDate(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value) || isNaN(new Date(value + 'T00:00:00').getTime())) {
    throw new PlannerError(`${field} debe ser una fecha YYYY-MM-DD.`);
  }
}
function assertTime(value, field) {
  if (value !== null && (typeof value !== 'string' || !TIME_RE.test(value))) {
    throw new PlannerError(`${field} debe ser una hora HH:MM (24 h) o null.`);
  }
}

function isRecurring(task) {
  return !!(task && task.recurrence && task.recurrence.enabled);
}

function isCompletedOn(task, dateStr) {
  return isRecurring(task)
    ? Array.isArray(task.completedOccurrences) && task.completedOccurrences.includes(dateStr)
    : !!task.completed;
}

function tagName(tags, tagId) {
  const tag = tags.find(t => t.id === tagId) || tags.find(t => t.id === 'default');
  return tag ? tag.name : null;
}

const DAY_NAMES = ['', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom'];
function describeRecurrence(rec) {
  if (!rec || !rec.enabled) return null;
  const interval = rec.interval || rec.weeksInterval || 1;
  let text;
  if ((rec.unit || 'weekly') === 'weekly') {
    const days = (rec.days || []).map(d => DAY_NAMES[d]).join(', ');
    text = interval === 1 ? `cada semana (${days})` : `cada ${interval} semanas (${days})`;
  } else if (rec.unit === 'monthly') {
    text = interval === 1 ? 'cada mes' : `cada ${interval} meses`;
  } else {
    text = interval === 1 ? 'cada año' : `cada ${interval} años`;
  }
  if (rec.endType === 'date' && rec.endDate) text += `, hasta ${rec.endDate}`;
  if (rec.endType === 'count' && rec.endCount) text += `, ${rec.endCount} veces`;
  return text;
}

function occurrenceView(ctx, task, dateStr) {
  return {
    task_id: task.id,
    date: dateStr || '',
    title: task.title || '',
    description: task.description || '',
    start_time: task.startTime || null,
    end_time: task.endTime || null,
    duration_min: ctx.getTaskDurationMinutes(task),
    activity_id: task.tagId || 'default',
    activity: tagName(ctx.tags, task.tagId),
    completed: dateStr ? isCompletedOn(task, dateStr) : !!task.completed,
    recurring: isRecurring(task),
    repeats: describeRecurrence(task.recurrence),
    series_start: isRecurring(task) ? task.date : undefined
  };
}

function* eachDate(from, to) {
  const day = new Date(from + 'T00:00:00');
  const last = new Date(to + 'T00:00:00');
  while (day <= last) {
    yield new Date(day);
    day.setDate(day.getDate() + 1);
  }
}

// ─── Lectura ────────────────────────────────────────────────────────────────
const MAX_RANGE_DAYS = 92;

function listAgenda({ tasks, tags }, { from, to, includeCompleted = true }) {
  assertDate(from, 'from');
  to = to || from;
  assertDate(to, 'to');
  if (to < from) throw new PlannerError('to no puede ser anterior a from.');
  const ctx = createAppContext({ tasks, tags });
  const days = [];
  for (const day of eachDate(from, to)) {
    if (days.length >= MAX_RANGE_DAYS) throw new PlannerError(`El rango puede tener como máximo ${MAX_RANGE_DAYS} días.`);
    const dateStr = ctx.formatDate(day);
    // Mismo filtro y orden que el planner: ocurrencias del día ordenadas por
    // posición, pendientes antes que completadas, con hora en orden cronológico.
    const dayTasks = ctx.tasks.filter(t => t.date && ctx.checkTaskOccurrence(t, day));
    ctx.sortDayTasks(dayTasks, dateStr);
    const items = dayTasks
      .map(t => occurrenceView(ctx, t, dateStr))
      .filter(item => includeCompleted || !item.completed);
    days.push({ date: dateStr, tasks: items });
  }
  return { time_zone: TIME_ZONE, today: nowInPlannerZone().date, days };
}

function searchTasks({ tasks, tags }, { query, includeArchived = true, limit = 30 }) {
  const ctx = createAppContext({ tasks, tags });
  const q = ctx.normalizeForKeyword(query);
  if (!q) throw new PlannerError('Escribe algo para buscar.');
  const matches = ctx.tasks.filter(t => {
    if (!includeArchived && !t.date) return false;
    const text = ctx.normalizeForKeyword(`${t.title || ''} ${t.description || ''}`);
    return text.includes(q);
  });
  // Las más recientes primero (las archivadas al final).
  matches.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return {
    total: matches.length,
    tasks: matches.slice(0, Math.max(1, Math.min(limit, 100))).map(t => ({
      ...occurrenceView(ctx, t, isRecurring(t) ? null : t.date),
      archived: !t.date,
      completed: isRecurring(t) ? undefined : !!t.completed,
      completed_dates: isRecurring(t) ? (t.completedOccurrences || []).slice(-10) : undefined
    }))
  };
}

// ─── Escritura ──────────────────────────────────────────────────────────────
function resolveTagId(ctx, activity, title) {
  if (activity === undefined || activity === null || activity === '') {
    // Igual que el editor: la actividad se deduce de las palabras clave del título.
    return ctx.findTagByKeywordsInText(title || '') || 'default';
  }
  const byId = ctx.tags.find(t => t.id === activity);
  if (byId) return byId.id;
  const norm = ctx.normalizeForKeyword(activity);
  const byName = ctx.tags.find(t => ctx.normalizeForKeyword(t.name) === norm);
  if (byName) return byName.id;
  const names = ctx.tags.map(t => t.name).join(', ');
  throw new PlannerError(`No existe la actividad "${activity}". Actividades disponibles: ${names}.`);
}

function buildRecurrence(input, existing) {
  if (input === undefined) return existing;
  if (input === null) return null;
  const unit = input.unit || 'weekly';
  if (!['weekly', 'monthly', 'yearly'].includes(unit)) throw new PlannerError('recurrence.unit debe ser weekly, monthly o yearly.');
  const interval = Math.max(1, parseInt(input.interval, 10) || 1);
  const days = unit === 'weekly' ? [...new Set(input.days || [])].map(Number).sort((a, b) => a - b) : [];
  if (unit === 'weekly' && (days.length === 0 || days.some(d => !(d >= 1 && d <= 7)))) {
    throw new PlannerError('recurrence.days debe tener días de 1 (lunes) a 7 (domingo).');
  }
  const endType = input.end_type || 'never';
  if (!['never', 'date', 'count'].includes(endType)) throw new PlannerError('recurrence.end_type debe ser never, date o count.');
  if (endType === 'date') assertDate(input.end_date, 'recurrence.end_date');
  const endCount = endType === 'count' ? (parseInt(input.end_count, 10) || 10) : null;
  // Mismo formato que guarda el editor de tareas.
  return {
    enabled: true,
    unit,
    interval,
    weeksInterval: unit === 'weekly' ? interval : 1,
    days,
    endType,
    endDate: endType === 'date' ? input.end_date : null,
    endCount,
    exceptions: existing ? [...(existing.exceptions || [])] : []
  };
}

// Completa inicio / fin / duración como el editor: con dos de los tres se
// deduce el tercero. Si solo cambia la hora de inicio de una tarea con inicio
// y fin, el fin se corre para conservar la duración (mover la tarea).
function resolveTiming(ctx, base, patch) {
  let startTime = base.startTime || null;
  let endTime = base.endTime || null;
  let duration = base.duration ?? null;
  const has = key => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined;
  if (has('start_time')) assertTime(patch.start_time, 'start_time');
  if (has('end_time')) assertTime(patch.end_time, 'end_time');
  if (has('duration_min') && patch.duration_min !== null && !(Number(patch.duration_min) > 0)) {
    throw new PlannerError('duration_min debe ser un número de minutos mayor que 0, o null.');
  }
  const oldDuration = ctx.getTaskDurationMinutes({ startTime, endTime, duration });

  if (has('start_time')) startTime = patch.start_time;
  if (has('end_time')) endTime = patch.end_time;
  if (has('duration_min')) duration = patch.duration_min === null ? null : Math.round(Number(patch.duration_min));

  if (has('start_time') && !has('end_time') && !has('duration_min') && startTime && base.startTime && base.endTime && oldDuration) {
    endTime = ctx.wrapMinutesToHHMM(ctx.hhmmToMinutes(startTime) + oldDuration);
  }
  if (has('duration_min') && !has('end_time') && startTime && duration) {
    endTime = ctx.wrapMinutesToHHMM(ctx.hhmmToMinutes(startTime) + duration);
  }
  const s = ctx.hhmmToMinutes(startTime);
  const e = ctx.hhmmToMinutes(endTime);
  if (s !== null && e !== null) duration = ctx.diffStartEndMinutes(s, e);
  else if (s !== null && e === null && duration) endTime = ctx.wrapMinutesToHHMM(s + duration);
  else if (s === null && e !== null && duration) startTime = ctx.wrapMinutesToHHMM(e - duration);
  return { startTime, endTime, duration };
}

function findTask(ctx, taskId) {
  const task = ctx.tasks.find(t => t.id === taskId);
  if (!task) throw new PlannerError(`No existe la tarea ${taskId}. Búscala con list_agenda o search_tasks.`);
  return task;
}

function requireOccurrence(ctx, task, occurrenceDate) {
  if (!occurrenceDate) {
    throw new PlannerError('Esta tarea se repite: indica occurrence_date (el día de la ocurrencia que quieres cambiar).');
  }
  assertDate(occurrenceDate, 'occurrence_date');
  if (!ctx.checkTaskOccurrence(task, new Date(occurrenceDate + 'T00:00:00'))) {
    throw new PlannerError(`La tarea no aparece el ${occurrenceDate}.`);
  }
}

function createTask(state, input) {
  const ctx = createAppContext(state);
  assertDate(input.date, 'date');
  const timing = resolveTiming(ctx, {}, input);
  const title = (input.title || '').trim();
  const formData = {
    title,
    description: (input.description || '').trim(),
    tagId: resolveTagId(ctx, input.activity, title),
    isBriefcase: false,
    date: input.date,
    startTime: timing.startTime,
    endTime: timing.endTime,
    duration: timing.duration,
    recurrence: buildRecurrence(input.recurrence, null),
    alarm: false
  };
  const before = ctx.tasks.length;
  ctx.applyTaskChanges('all', formData, null, null);
  const created = ctx.tasks[before];
  if (!created) throw new PlannerError('No se pudo crear la tarea.');
  // La hora ya viene en sus campos: que la app no intente leerla de la descripción.
  created._timeFieldsMigrated = true;
  return { tasks: ctx.tasks, result: occurrenceView(ctx, created, created.date) };
}

const SCOPES = ['only-this', 'following', 'all'];

function updateTask(state, input) {
  const ctx = createAppContext(state);
  const task = findTask(ctx, input.task_id);
  const recurring = isRecurring(task);
  const scope = recurring ? input.scope : 'all';
  if (recurring) {
    if (!SCOPES.includes(scope)) {
      throw new PlannerError('Esta tarea se repite: indica scope = only-this (solo ese día), following (ese día y los siguientes) o all (toda la serie).');
    }
    requireOccurrence(ctx, task, input.occurrence_date);
  }
  if (input.date !== undefined) assertDate(input.date, 'date');

  const timing = resolveTiming(ctx, task, input);
  const title = input.title !== undefined ? input.title : task.title;
  const recurrence = buildRecurrence(input.recurrence, task.recurrence || null);
  if (recurrence && input.recurrence && task.recurrence && task.recurrence.anchorDate &&
      (input.date === undefined || input.date === task.date) &&
      recurrence.unit === task.recurrence.unit &&
      recurrence.interval === (task.recurrence.interval || task.recurrence.weeksInterval || 1)) {
    recurrence.anchorDate = task.recurrence.anchorDate;
  }
  const formData = {
    title,
    description: input.description !== undefined ? input.description : (task.description || ''),
    tagId: input.activity !== undefined ? resolveTagId(ctx, input.activity, title) : (task.tagId || 'default'),
    isBriefcase: false,
    date: (scope === 'all' || scope === 'following') && input.date !== undefined ? input.date : task.date,
    startTime: timing.startTime,
    endTime: timing.endTime,
    duration: timing.duration,
    recurrence,
    alarm: !!(task.alarm && timing.startTime)
  };

  const occurrence = recurring ? input.occurrence_date : null;
  const wasCompleted = recurring ? isCompletedOn(task, occurrence) : !!task.completed;
  const before = ctx.tasks.length;
  if (!recurring && !task.date) {
    throw new PlannerError('La tarea está en Archivados; este conector solo edita tareas del calendario.');
  }
  if (scope === 'following' && !ctx.hasEarlierRecurringOccurrence(task, occurrence)) {
    // Es la primera ocurrencia: "esta y las siguientes" es toda la serie.
    ctx.applyTaskChanges('all', formData, task.id, occurrence);
  } else {
    ctx.applyTaskChanges(scope, formData, task.id, occurrence);
  }
  let resultTask = ctx.tasks.length > before ? ctx.tasks[ctx.tasks.length - 1] : ctx.tasks.find(t => t.id === task.id);
  if (scope === 'only-this' && ctx.tasks.length > before) {
    // La ocurrencia separada conserva su estado de completado y puede ir a otro día.
    resultTask.completed = wasCompleted;
    resultTask._timeFieldsMigrated = true;
    if (input.date && input.date !== occurrence) {
      resultTask.date = input.date;
      ctx.adjustPositionForModifiedTime(resultTask);
    }
  }
  const shownDate = isRecurring(resultTask) ? (scope === 'all' ? occurrence : resultTask.date) : resultTask.date;
  return { tasks: ctx.tasks, result: occurrenceView(ctx, resultTask, shownDate) };
}

async function setTaskCompleted(state, input) {
  const ctx = createAppContext(state);
  const task = findTask(ctx, input.task_id);
  let occurrence = task.date;
  if (isRecurring(task)) {
    requireOccurrence(ctx, task, input.occurrence_date);
    occurrence = input.occurrence_date;
  }
  if (isCompletedOn(task, occurrence) !== !!input.completed) {
    // Misma función que el check de la app (posición en el día y, si está
    // activado en Preferencias, hora de fin automática).
    await ctx.toggleTaskCompletion(task, occurrence);
  }
  return { tasks: ctx.tasks, result: occurrenceView(ctx, task, occurrence) };
}

function deleteTask(state, input) {
  const ctx = createAppContext(state);
  const task = findTask(ctx, input.task_id);
  const view = occurrenceView(ctx, task, isRecurring(task) ? input.occurrence_date : task.date);
  if (!isRecurring(task)) {
    return { tasks: ctx.tasks.filter(t => t.id !== task.id), result: { deleted: 'task', task: view } };
  }
  if (input.scope === 'all') {
    return { tasks: ctx.tasks.filter(t => t.id !== task.id), result: { deleted: 'series', task: view } };
  }
  if (input.scope !== 'only-this') {
    throw new PlannerError('Esta tarea se repite: indica scope = only-this (solo ese día) o all (toda la serie).');
  }
  requireOccurrence(ctx, task, input.occurrence_date);
  // Igual que "Eliminar solo esta ocurrencia": se agrega como excepción.
  task.recurrence.exceptions ||= [];
  if (!task.recurrence.exceptions.includes(input.occurrence_date)) task.recurrence.exceptions.push(input.occurrence_date);
  return { tasks: ctx.tasks, result: { deleted: 'occurrence', task: { ...view, date: input.occurrence_date } } };
}

// ─── Diff contra lo leído de la base ─────────────────────────────────────────
const COSMETIC_KEYS = new Set(['position', 'positionOverrides']);

// Devuelve qué filas insertar, actualizar o borrar. Una actualización es
// "cosmética" si solo cambió el orden dentro del día.
function diffTasks(originalById, nextTasks) {
  const inserts = [];
  const updates = [];
  const deletes = [];
  const seen = new Set();
  for (const task of nextTasks) {
    if (!task || !task.id) continue;
    seen.add(task.id);
    const original = originalById.get(task.id);
    if (!original) { inserts.push(task); continue; }
    if (JSON.stringify(original) === JSON.stringify(task)) continue;
    const keys = new Set([...Object.keys(original), ...Object.keys(task)]);
    const cosmetic = [...keys].every(k => COSMETIC_KEYS.has(k) || JSON.stringify(original[k]) === JSON.stringify(task[k]));
    updates.push({ task, cosmetic });
  }
  for (const id of originalById.keys()) {
    if (!seen.has(id)) deletes.push(id);
  }
  return { inserts, updates, deletes };
}

module.exports = {
  TIME_ZONE,
  PlannerError,
  nowInPlannerZone,
  createAppContext,
  listAgenda,
  searchTasks,
  createTask,
  updateTask,
  setTaskCompleted,
  deleteTask,
  diffTasks
};
