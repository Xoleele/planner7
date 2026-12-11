// node tests/mcp-logic.cjs — lógica del conector MCP, sin red ni Supabase.
const assert = require('node:assert/strict');
const logic = require('../api/_lib/planner-logic.js');

const tags = [
  { id: 'default', name: 'Por defecto' },
  { id: 'sport', name: 'Deporte', keywords: ['gym', 'correr'] },
  { id: 'work', name: 'Trabajo', visible: false }
];
const baseTasks = () => [
  { id: 'gym', title: 'Gym', description: '', tagId: 'sport', date: '2026-12-07', startTime: '07:00', endTime: '08:00',
    duration: 60, position: 0, alarm: false,
    recurrence: { enabled: true, unit: 'weekly', interval: 1, weeksInterval: 1, days: [1, 3, 5], endType: 'never',
      endDate: null, endCount: null, exceptions: ['2026-12-11'] },
    completedOccurrences: ['2026-12-07'] },
  { id: 'meet', title: 'Reunión con Ana', description: 'Sala 2', tagId: 'work', date: '2026-12-09', startTime: '10:00',
    endTime: '11:00', duration: 60, position: 10, completed: false },
  { id: 'note', title: 'Comprar pan', description: '', tagId: 'default', date: '2026-12-09', startTime: null,
    endTime: null, duration: null, position: 20, completed: true },
  { id: 'arch', title: 'Idea archivada', description: '', tagId: 'default', date: '', position: 0 }
];
const state = (extra = {}) => ({ tasks: baseTasks(), tags, preferences: {}, ...extra });
const day = (agenda, date) => agenda.days.find(d => d.date === date).tasks.map(t => t.task_id);

(async () => {
  // Las funciones de la app se cargan y siguen existiendo con el mismo nombre.
  {
    const ctx = logic.createAppContext(state());
    for (const name of ['checkTaskOccurrence', 'sortDayTasks', 'applyTaskChanges', 'toggleTaskCompletion',
      'prepareRecurringSplit', 'findTagByKeywordsInText']) {
      assert.equal(typeof ctx[name], 'function', name);
    }
  }

  // Agenda: expande repeticiones, respeta excepciones y ordena como el planner.
  {
    const agenda = logic.listAgenda(state(), { from: '2026-12-07', to: '2026-12-13' });
    assert.equal(agenda.time_zone, 'America/Santiago');
    assert.deepEqual(day(agenda, '2026-12-07'), ['gym']);
    assert.deepEqual(day(agenda, '2026-12-09'), ['gym', 'meet', 'note']);
    assert.deepEqual(day(agenda, '2026-12-11'), [], 'excepción');
    const gymMonday = agenda.days[0].tasks[0];
    assert.equal(gymMonday.completed, true);
    assert.equal(gymMonday.recurring, true);
    assert.equal(gymMonday.repeats, 'cada semana (lun, mié, vie)');
    assert.equal(agenda.days[2].tasks[1].activity, 'Trabajo', 'las actividades ocultas igual se listan');
    const pending = logic.listAgenda(state(), { from: '2026-12-09', includeCompleted: false });
    assert.deepEqual(pending.days[0].tasks.map(t => t.task_id), ['gym', 'meet']);
    assert.throws(() => logic.listAgenda(state(), { from: '2026-01-01', to: '2026-12-31' }), logic.PlannerError);
    assert.throws(() => logic.listAgenda(state(), { from: '2026-12-10', to: '2026-12-01' }), logic.PlannerError);
  }

  // Búsqueda sin acentos ni mayúsculas.
  {
    const found = logic.searchTasks(state(), { query: 'REUNION' });
    assert.deepEqual(found.tasks.map(t => t.task_id), ['meet']);
    assert.equal(logic.searchTasks(state(), { query: 'idea', includeArchived: false }).total, 0);
    assert.equal(logic.searchTasks(state(), { query: 'idea' }).tasks[0].archived, true);
  }

  // Crear: completa la hora de fin y elige la actividad por palabra clave.
  {
    const { tasks, result } = logic.createTask(state(), { date: '2026-12-10', title: 'Correr en el parque', start_time: '18:30', duration_min: 45 });
    const created = tasks.find(t => t.id === result.task_id);
    assert.match(created.id, /^task-\d+-\d+$/);
    assert.equal(created.endTime, '19:15');
    assert.equal(created.duration, 45);
    assert.equal(created.tagId, 'sport');
    assert.equal(created.recurrence, null);
    assert.equal(created._timeFieldsMigrated, true);
    assert.equal(typeof created.position, 'number');
    const byName = logic.createTask(state(), { date: '2026-12-10', title: 'Informe', activity: 'trabajo' });
    assert.equal(byName.result.activity_id, 'work');
    assert.throws(() => logic.createTask(state(), { date: '2026-12-10', title: 'X', activity: 'nada' }), /No existe la actividad/);
    assert.throws(() => logic.createTask(state(), { date: '10-12-2026', title: 'X' }), logic.PlannerError);
    const series = logic.createTask(state(), { date: '2026-12-08', title: 'Inglés', recurrence: { unit: 'weekly', days: [2, 4], end_type: 'count', end_count: 4 } });
    const agenda = logic.listAgenda({ tasks: series.tasks, tags }, { from: '2026-12-08', to: '2026-12-31' });
    const dates = agenda.days.filter(d => d.tasks.some(t => t.task_id === series.result.task_id)).map(d => d.date);
    assert.deepEqual(dates, ['2026-12-08', '2026-12-10', '2026-12-15', '2026-12-17']);
  }

  // Mover una tarea simple: cambiar solo el inicio conserva la duración.
  {
    const { tasks } = logic.updateTask(state(), { task_id: 'meet', date: '2026-12-10', start_time: '15:00' });
    const meet = tasks.find(t => t.id === 'meet');
    assert.equal(meet.date, '2026-12-10');
    assert.equal(meet.startTime, '15:00');
    assert.equal(meet.endTime, '16:00');
    assert.equal(meet.title, 'Reunión con Ana');
    const cleared = logic.updateTask(state(), { task_id: 'meet', start_time: null, end_time: null }).tasks.find(t => t.id === 'meet');
    assert.equal(cleared.startTime, null);
    assert.equal(cleared.endTime, null);
    assert.equal(cleared.duration, 60);
    assert.throws(() => logic.updateTask(state(), { task_id: 'arch', title: 'x' }), /Archivados/);
    assert.throws(() => logic.updateTask(state(), { task_id: 'nope', title: 'x' }), /No existe la tarea/);
  }

  // Repetidas: exigen ocurrencia y alcance.
  {
    assert.throws(() => logic.updateTask(state(), { task_id: 'gym', title: 'x' }), /scope/);
    assert.throws(() => logic.updateTask(state(), { task_id: 'gym', scope: 'all', title: 'x' }), /occurrence_date/);
    assert.throws(() => logic.updateTask(state(), { task_id: 'gym', scope: 'all', occurrence_date: '2026-12-08', title: 'x' }), /no aparece/);
  }

  // Solo esta ocurrencia, movida a otro día: excepción + tarea independiente.
  {
    const { tasks, result } = logic.updateTask(state(), { task_id: 'gym', occurrence_date: '2026-12-07', scope: 'only-this', date: '2026-12-08', start_time: '19:00' });
    const gym = tasks.find(t => t.id === 'gym');
    assert.ok(gym.recurrence.exceptions.includes('2026-12-07'));
    const single = tasks.find(t => t.id === result.task_id);
    assert.equal(single.date, '2026-12-08');
    assert.equal(single.startTime, '19:00');
    assert.equal(single.endTime, '20:00');
    assert.equal(single.recurrence, null);
    assert.equal(single.completed, true, 'conserva el completado de esa ocurrencia');
  }

  // Esta y las siguientes: divide la serie como el editor de la app.
  {
    const { tasks, result } = logic.updateTask(state(), { task_id: 'gym', occurrence_date: '2026-12-09', scope: 'following', start_time: '06:30' });
    const past = tasks.find(t => t.id === 'gym');
    const future = tasks.find(t => t.id === result.task_id);
    assert.notEqual(future.id, 'gym');
    assert.equal(past.recurrence.endType, 'date');
    assert.equal(past.recurrence.endDate, '2026-12-08');
    assert.equal(past.startTime, '07:00');
    assert.equal(future.date, '2026-12-09');
    assert.equal(future.startTime, '06:30');
    assert.equal(future.endTime, '07:30');
    assert.deepEqual(future.recurrence.exceptions, ['2026-12-11']);
    // En la primera ocurrencia, "siguientes" es toda la serie.
    const first = logic.updateTask(state(), { task_id: 'gym', occurrence_date: '2026-12-07', scope: 'following', title: 'Gimnasio' });
    assert.equal(first.tasks.length, 4);
    assert.equal(first.tasks.find(t => t.id === 'gym').title, 'Gimnasio');
  }

  // Toda la serie: cambiar los días conserva excepciones.
  {
    const { tasks } = logic.updateTask(state(), { task_id: 'gym', occurrence_date: '2026-12-09', scope: 'all', recurrence: { unit: 'weekly', days: [2, 4] } });
    const gym = tasks.find(t => t.id === 'gym');
    assert.deepEqual(gym.recurrence.days, [2, 4]);
    assert.deepEqual(gym.recurrence.exceptions, ['2026-12-11']);
    assert.equal(gym.startTime, '07:00');
  }

  // Completar: mismo efecto que el check de la app.
  {
    const done = await logic.setTaskCompleted(state(), { task_id: 'gym', occurrence_date: '2026-12-09', completed: true });
    const gym = done.tasks.find(t => t.id === 'gym');
    assert.deepEqual(gym.completedOccurrences, ['2026-12-07', '2026-12-09']);
    assert.ok(gym.positionOverrides['2026-12-09'] > 20, 'va al final del día');
    const undone = await logic.setTaskCompleted(state(), { task_id: 'note', completed: false });
    assert.equal(undone.tasks.find(t => t.id === 'note').completed, false);
    const same = await logic.setTaskCompleted(state(), { task_id: 'note', completed: true });
    assert.deepEqual(same.tasks, baseTasks(), 'sin cambios si ya estaba así');
    const auto = await logic.setTaskCompleted(state({ preferences: { autoSetEndTimeOnComplete: true } }), { task_id: 'note', completed: false });
    assert.equal(auto.tasks.find(t => t.id === 'note').endTime, null, 'descompletar no toca la hora');
    const withEnd = await logic.setTaskCompleted(state({ preferences: { autoSetEndTimeOnComplete: true } }), { task_id: 'meet', completed: true });
    assert.equal(withEnd.tasks.find(t => t.id === 'meet').endTime, '11:00', 'con hora de fin, se conserva');
  }

  // Borrar.
  {
    assert.equal(logic.deleteTask(state(), { task_id: 'meet' }).tasks.some(t => t.id === 'meet'), false);
    assert.throws(() => logic.deleteTask(state(), { task_id: 'gym', occurrence_date: '2026-12-09' }), /scope/);
    const one = logic.deleteTask(state(), { task_id: 'gym', occurrence_date: '2026-12-09', scope: 'only-this' });
    assert.deepEqual(one.tasks.find(t => t.id === 'gym').recurrence.exceptions, ['2026-12-11', '2026-12-09']);
    assert.equal(one.result.deleted, 'occurrence');
    const all = logic.deleteTask(state(), { task_id: 'gym', scope: 'all' });
    assert.equal(all.tasks.some(t => t.id === 'gym'), false);
  }

  // Diff: separa contenido, orden y borrados.
  {
    const original = new Map(baseTasks().map(t => [t.id, t]));
    const next = baseTasks();
    next[1].title = 'Cambiada';
    next[2].position = 99;
    next.splice(3, 1);
    next.push({ id: 'new', title: 'Nueva' });
    const diff = logic.diffTasks(original, next);
    assert.deepEqual(diff.inserts.map(t => t.id), ['new']);
    assert.deepEqual(diff.updates.map(u => [u.task.id, u.cosmetic]), [['meet', false], ['note', true]]);
    assert.deepEqual(diff.deletes, ['arch']);
  }

  console.log('mcp-logic: OK');
})().catch(err => { console.error(err); process.exit(1); });
