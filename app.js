import { connect } from './storage.js';
import {
  attendanceMonth, cleanBackup, cleanWorkout, dateLabel, isId, localDate, machineKey, machineSeries,
  MAX_BACKUP_BYTES, MAX_BACKUP_WORKOUTS, MAX_SETS, monthlyAttendance, repLabel, workoutCsv,
} from './model.js';
import {
  daysThisWeek, nextRoutineDay, priorLoad, repsPerSet, rotation,
  routineLabel, routineTag, setsPerExercise, weeklyGoal,
} from './routine.js';

const element = id => document.getElementById(id);
const dateInput = element('workout-date');
const noteInput = element('notes');
const setList = element('set-list');
const daySelect = element('routine-day');
const exercises = element('routine-exercises');
const exerciseFields = new WeakMap();
const weightChart = element('weight-chart');
const signInForm = element('sign-in-form');
const workoutForm = element('workout-form');
const views = [...document.querySelectorAll('[data-view]')];
const weightNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const signedWeight = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, signDisplay: 'exceptZero' });
const calendarRange = element('attendance-range');
const weightDays = element('weight-days');
const weightMachines = element('weight-machines');
const weightUnits = element('weight-units');
const workoutGroups = rotation.map(({ day, name, exercises }) => ({
  key: String(day),
  label: 'Day ' + day,
  name,
  machines: exercises.flatMap(exercise => {
    const names = exercise.alternative ? [exercise.name, exercise.alternative] : [exercise.name];
    return names.map(machine => ({
      key: machineKey(machine), name: machine, unit: exercise.perSide ? 'lb per side' : 'lb',
    }));
  }),
}));
const rotationMachineKeys = new Set(workoutGroups.flatMap(group => group.machines.map(machine => machine.key)));
const monthOptions = { month: 'long', year: 'numeric' };
const shortMonthOptions = { month: 'short', year: 'numeric' };
const weekdays = ['short', 'narrow'].map(weekday => {
  const format = new Intl.DateTimeFormat(undefined, { weekday, timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, index) => format.format(new Date(Date.UTC(2024, 0, index + 1))));
});

let store;
let workouts = [];
let editor;
let draftChanged = false;
let planDirty = false;
let activeDraft;
let storedDraft;
let draftWarning = '';
let userId = null;
let session = 0;
let activeView = 'log';
let seriesByMachine = new Map();
let selectedWeightDay;
let selectedWeightMachine;
let activeWeightSeries;
let selectedMonth = localDate().slice(0, 7);
let calendarMonths = 1;
let busy = false;

function make(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notice(message, error = false) {
  const box = element('notice');
  box.textContent = message;
  box.hidden = !message;
  box.classList.toggle('error', error);
}

function showView(view, focus = true) {
  activeView = view;
  for (const tab of views) {
    const selected = tab.dataset.view === view;
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
    element(tab.dataset.view + '-view').hidden = !selected;
  }
  if (view === 'progress') {
    renderAttendance();
    drawWeightChart();
  }
  if (focus) {
    const heading = element(view + '-title');
    heading.tabIndex = -1;
    heading.focus();
    window.scrollTo(0, 0);
  }
}

function showStartup(heading, message, retry = false) {
  element('app').hidden = true;
  element('sign-in-panel').hidden = true;
  element('startup').hidden = false;
  element('startup-title').textContent = heading;
  element('startup-message').textContent = message;
  element('retry').hidden = !retry;
}

async function run(button, action) {
  if (busy) return;
  busy = true;
  const generation = session;
  button.disabled = true;
  notice('');
  try {
    await action(generation);
  } catch (error) {
    if (generation === session) notice(error.message || 'Something went wrong. Please try again.', true);
  } finally {
    busy = false;
    button.disabled = false;
  }
}

function updateSetLabels() {
  const rows = [...setList.children];
  for (const [index, row] of rows.entries()) {
    const name = 'Set ' + (index + 1);
    row.querySelector('legend').textContent = name;
    row.querySelector('.remove-set').setAttribute('aria-label', 'Remove ' + name.toLowerCase());
  }
  element('no-sets').hidden = rows.length > 0;
  element('set-count').textContent = rows.length;
  element('set-count').hidden = rows.length === 0;
  element('add-set').hidden = rows.length >= MAX_SETS;
}

function readSet(row) {
  const input = name => row.querySelector('[name="' + name + '"]');
  return {
    machine: input('machine').value,
    weight: input('weight').valueAsNumber,
    unit: input('unit').value,
    reps: input('reps').valueAsNumber,
    ...(row.dataset.perSide ? { per_side: true } : {}),
  };
}

function setReference(row) {
  const set = readSet(row);
  const label = row.querySelector('.set-reference');
  label.hidden = !set.machine.trim();
  label.textContent = loadReference(set.machine, set.unit, set.per_side).label;
}

function addSet(set, focus = false) {
  if (setList.children.length >= MAX_SETS) return;
  const row = element('set-template').content.firstElementChild.cloneNode(true);

  for (const name of ['machine', 'weight', 'unit', 'reps']) {
    const value = set[name];
    if (typeof value === 'string' || Number.isFinite(value)) row.querySelector('[name="' + name + '"]').value = value;
  }
  if (set.per_side) {
    row.dataset.perSide = 'true';
    row.querySelector('.weight-label').textContent = 'Weight per side';
  }
  row.addEventListener('input', event => {
    if (event.target.name === 'machine' || event.target.name === 'unit') setReference(row);
  });
  row.querySelector('.remove-set').addEventListener('click', () => {
    const next = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    updateSetLabels();
    changeDraft();
    (next?.querySelector('.remove-set') ?? element('add-set')).focus();
  });

  setList.append(row);
  setReference(row);
  updateSetLabels();
  if (focus) row.querySelector(set.machine ? '[name="weight"]' : '[name="machine"]').focus();
}

function loadReference(machine, unit, perSide) {
  const previous = priorLoad(workouts, machine, unit, perSide, dateInput.value || localDate(), editor.id);
  const loadUnit = unit + (perSide ? ' per side' : '');
  const label = previous
    ? 'Last ' + weightNumber.format(previous.weight) + ' ' + loadUnit + ' · ' + dateLabel(previous.date)
    : 'No previous weight';
  return { previous, label, loadUnit };
}

function renderExercise(exercise, existing, draft) {
  const card = make('section', undefined, 'card routine-exercise');
  const description = make('div', undefined, 'exercise-description');
  const title = make('h2', exercise.alternative ? 'Shrugs' : exercise.name);
  const prescribed = setsPerExercise + ' sets × ' + repsPerSet + ' reps';
  description.append(title, make('p', prescribed, 'muted'));
  if (exercise.optional) description.append(make('p', 'Optional', 'optional'));
  const reference = make('p', undefined, 'exercise-reference');
  description.append(reference);
  card.append(description);

  const fields = make('div', undefined, 'exercise-fields');
  const include = make('input');
  include.type = 'checkbox';

  const weight = make('input');
  weight.type = 'number';
  weight.min = '0';
  weight.max = '9999';
  weight.step = '0.01';
  weight.inputMode = 'decimal';
  weight.setAttribute('aria-label', title.textContent + (exercise.perSide ? ' weight in lb per side' : ' weight in lb'));
  const weightLabel = make('label', exercise.perSide ? 'lb per side' : 'Weight (lb)');
  weightLabel.append(weight);

  const stored = existing?.sets.find(set => set.machine === exercise.name || set.machine === exercise.alternative);
  let machine = draft?.machine ?? stored?.machine ?? exercise.name;
  if (machine !== exercise.alternative) machine = exercise.name;
  const exerciseState = { exercise, include, weight, machine: () => machine, done: draft?.done === true, update };
  include.checked = draft?.include ?? (existing ? Boolean(stored?.routine) : !exercise.optional);
  weight.disabled = !editor.live && !include.checked;
  function setWeight(saved) {
    const defaultWeight = machine === exercise.name ? exercise.weight : undefined;
    weight.value = saved ?? loadReference(machine, 'lb', exercise.perSide).previous?.weight ?? defaultWeight ?? '';
  }
  setWeight(draft?.weight ?? stored?.weight);
  include.addEventListener('input', () => { weight.disabled = !include.checked; });

  if (exercise.alternative) {
    const choice = make('select');
    const label = make('label', 'Shrug type');
    choice.append(new Option('Cable', exercise.name), new Option('Machine', exercise.alternative));
    choice.value = machine;
    choice.addEventListener('input', () => {
      machine = choice.value;
      exerciseState.done = false;
      setWeight(machine === stored?.machine ? stored.weight : undefined);
    });
    label.append(choice);
    fields.append(label);
  }

  const checkLabel = make('label', undefined, 'exercise-check');
  include.setAttribute('aria-label', 'Log ' + title.textContent);
  checkLabel.append(include, 'Log exercise');
  checkLabel.hidden = editor.live;
  const doneButton = make('button', undefined, 'secondary exercise-done');
  doneButton.type = 'button';
  doneButton.hidden = !editor.live;
  doneButton.addEventListener('click', () => {
    if (!exerciseState.done) {
      if (!Number.isFinite(weight.valueAsNumber)) weight.setCustomValidity('Enter a weight for ' + machine + '.');
      const valid = weight.reportValidity();
      weight.setCustomValidity('');
      if (!valid) return;
    }
    exerciseState.done = !exerciseState.done;
    planDirty = true;
    update();
    changeDraft();
  });

  function update() {
    const { previous, label, loadUnit } = loadReference(machine, 'lb', exercise.perSide);
    const current = weight.valueAsNumber;
    const difference = previous && Number((current - previous.weight).toFixed(2));
    reference.textContent = label;
    if (Number.isFinite(difference) && difference !== 0 && weight.validity.valid) {
      const change = make('span', signedWeight.format(difference) + ' ' + loadUnit, 'load-change');
      change.classList.toggle('lower', difference < 0);
      change.setAttribute('aria-label', change.textContent + ' compared with last weight');
      reference.append(change);
    }
    card.classList.toggle('completed-exercise', exerciseState.done);
    doneButton.textContent = exerciseState.done ? '✓ Done' : 'Mark done';
    doneButton.setAttribute('aria-label', exerciseState.done
      ? 'Done: ' + machine + '. Select to undo.'
      : 'Mark done: ' + machine);
  }
  card.addEventListener('input', update);
  update();
  fields.append(weightLabel, checkLabel, doneButton);
  card.append(fields);
  exerciseFields.set(card, exerciseState);
  return card;
}

function showLogMode(mode, existing, draft) {
  editor.mode = mode;
  daySelect.value = mode;
  const preset = rotation.find(item => String(item.day) === mode);
  element('manual-sets').hidden = Boolean(preset);
  exercises.hidden = !preset;
  exercises.replaceChildren(...(preset?.exercises.map(exercise =>
    renderExercise(exercise, existing, draft?.exercises?.find(item => item.exercise === exercise.name))) ?? []));
  element('log-description').textContent = preset
    ? editor.live
      ? 'Check your last weight, then mark each machine done as you go.'
      : 'Adjust your weights and uncheck any exercise you skipped.'
    : 'Save a gym visit on its own, or add the sets you did.';
  element('save-workout').formNoValidate = editor.live;
  element('save-workout').textContent = existing ? 'Save changes' : editor.live ? 'Finish workout' : 'Save workout';
  planDirty = false;
  renderDraftStatus();
}

function readRoutineSets() {
  const loggedAt = editor.loggedAt ?? new Date().toISOString();
  const sets = [];
  for (const card of exercises.children) {
    const { exercise, include, weight, machine, done } = exerciseFields.get(card);
    if (!(editor.live ? done : include.checked)) continue;
    if (!Number.isFinite(weight.valueAsNumber)) throw new Error('Enter a weight for ' + machine() + '.');
    for (let index = 0; index < setsPerExercise; index++) {
      sets.push({
        machine: machine(), weight: weight.valueAsNumber, unit: 'lb', reps: repsPerSet,
        ...(exercise.perSide ? { per_side: true } : {}),
        routine: { day: Number(editor.mode), rep_max: repsPerSet, logged_at: loggedAt },
      });
    }
  }
  if (!sets.length) throw new Error(editor.live
    ? 'Mark at least one machine done before finishing.'
    : 'Choose at least one exercise, or switch to Custom or attendance only.');
  return sets;
}

function resetEditor(workout, draft) {
  const savedRoutine = workout && routineTag(workout);
  editor = {
    id: workout?.id ?? draft?.id ?? crypto.randomUUID(),
    revision: workout?.revision,
    loggedAt: savedRoutine?.logged_at ?? draft?.loggedAt,
    live: draft?.live === true,
  };
  dateInput.value = workout?.workout_date ?? draft?.date ?? localDate();
  noteInput.value = workout?.notes ?? draft?.notes ?? '';
  setList.replaceChildren();
  if (!savedRoutine) for (const set of workout?.sets ?? draft?.rows ?? []) addSet(set);
  updateSetLabels();
  element('rotation-controls').hidden = Boolean(workout);
  const day = savedRoutine?.day ?? (workout ? null : nextRoutineDay(workouts, dateInput.value));
  element('log-title').textContent = savedRoutine ? 'Edit ' + routineLabel(day) : workout ? 'Edit workout' : 'Log a workout';
  showLogMode(draft?.mode ?? (day ? String(day) : 'custom'), workout, draft);
  element('cancel-edit').hidden = !workout;
  draftChanged = Boolean(draft);
  planDirty = Boolean(draft?.planDirty);
}

function draftKey() {
  return 'gym-ledger:draft:v1:' + (userId ?? 'local');
}

function loadDraft() {
  activeDraft = undefined;
  storedDraft = null;
  draftWarning = '';
  try {
    storedDraft = window.localStorage.getItem(draftKey());
    const draft = JSON.parse(storedDraft);
    if (isId(draft?.id) && ['1', '2', '3', 'custom'].includes(draft.mode)) activeDraft = draft;
  } catch {
    // The log can still be used when browser storage is unavailable.
  }
}

function snapshotDraft() {
  return {
    id: editor.id, mode: editor.mode, date: dateInput.value, notes: noteInput.value,
    loggedAt: editor.loggedAt, live: editor.live, planDirty,
    rows: [...setList.children].map(row => ({
      ...readSet(row),
      weight: row.querySelector('[name="weight"]').value,
      reps: row.querySelector('[name="reps"]').value,
    })),
    exercises: [...exercises.children].map(card => {
      const { exercise, machine, include, weight, done } = exerciseFields.get(card);
      return { exercise: exercise.name, machine: machine(), include: include.checked, weight: weight.value, done };
    }),
  };
}

function renderDraftStatus() {
  element('session-panel').hidden = Boolean(editor.revision);
  if (editor.revision) return;
  element('session-title').textContent = editor.live ? 'Workout in progress' : activeDraft ? 'Workout draft' : 'Log as you go';
  element('start-live').hidden = editor.live || editor.mode === 'custom';
  element('discard-draft').hidden = !activeDraft;
  const status = element('draft-status');
  const message = draftWarning || (activeDraft
    ? 'Draft saved on this device.'
    : 'Your browser saves changes as you go.');
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle('draft-warning', Boolean(draftWarning));
  element('live-progress').hidden = !editor.live;
  if (editor.live) {
    const count = [...exercises.children].filter(card => exerciseFields.get(card).done).length;
    const progress = element('completed-exercises');
    progress.max = exercises.children.length;
    progress.value = count;
    const label = element('live-count');
    const summary = count + ' of ' + progress.max + ' machines done';
    if (label.textContent !== summary) label.textContent = summary;
  }
}

function changeDraft() {
  draftChanged = true;
  if (editor.revision) return;
  activeDraft = snapshotDraft();
  const value = JSON.stringify(activeDraft);
  try {
    if (window.localStorage.getItem(draftKey()) !== storedDraft) {
      draftWarning = 'This draft changed in another tab. Keep this tab open to retain these edits.';
    } else {
      window.localStorage.setItem(draftKey(), value);
      storedDraft = value;
      draftWarning = '';
    }
  } catch {
    draftWarning = 'This browser could not save the draft. Keep this page open until you finish.';
  }
  renderDraftStatus();
}

function clearDraft() {
  try {
    if (storedDraft && window.localStorage.getItem(draftKey()) === storedDraft
        && JSON.parse(storedDraft).id === activeDraft?.id) {
      window.localStorage.removeItem(draftKey());
      storedDraft = null;
    }
  } catch {
    return false;
  }
  activeDraft = undefined;
  draftWarning = '';
  return true;
}

function workoutFromEditor() {
  return cleanWorkout({
    id: editor.id,
    workout_date: dateInput.value,
    notes: noteInput.value,
    sets: editor.mode === 'custom' ? [...setList.children].map(readSet) : readRoutineSets(),
  });
}

function sameWorkout(saved, workout) {
  return JSON.stringify(cleanWorkout(saved)) === JSON.stringify(workout);
}

async function createWorkout(workout) {
  try {
    return await store.create(workout);
  } catch (error) {
    const saved = await store.list().then(rows => rows.find(row => row.id === workout.id)).catch(() => undefined);
    if (saved && sameWorkout(saved, workout)) return saved;
    throw error;
  }
}

function editWorkout(workout) {
  if (editor.revision && draftChanged && !window.confirm('Discard your current edits and open this workout?')) return;
  resetEditor(workout);
  showView('log');
}

async function deleteWorkout(workout, button) {
  if (!window.confirm('Delete the workout from ' + dateLabel(workout.workout_date) + '?')) return;
  await run(button, async generation => {
    await store.remove(workout.id, workout.revision);
    if (generation !== session) return;
    if (editor.revision && editor.id === workout.id) resetEditor(undefined, activeDraft);
    setWorkouts(workouts.filter(item => item.id !== workout.id));
    element('history-title').focus();
    notice('Workout deleted.');
  });
}

function renderHistory() {
  const list = element('history-list');
  list.replaceChildren();
  element('empty-history').hidden = workouts.length > 0;
  element('history-summary').textContent = workouts.length
    ? workouts.length + (workouts.length === 1 ? ' workout' : ' workouts')
    : 'Browse your gym visits and sets.';
  element('download-csv').disabled = workouts.length === 0;
  element('download-backup').disabled = workouts.length === 0;
  element('export-availability').textContent = workouts.length
    ? workouts.length + (workouts.length === 1 ? ' workout available to export.' : ' workouts available to export.')
    : 'Save or import a workout to enable downloads.';

  for (const workout of workouts) {
    const card = make('article', undefined, 'card history-card');
    const head = make('div', undefined, 'split history-head');
    const heading = make('h2', dateLabel(workout.workout_date, {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    }));
    const actions = make('div', undefined, 'history-actions');
    const edit = make('button', 'Edit', 'quiet');
    const remove = make('button', 'Delete', 'quiet danger');
    edit.type = 'button';
    remove.type = 'button';
    edit.addEventListener('click', () => editWorkout(workout));
    remove.addEventListener('click', () => deleteWorkout(workout, remove));
    actions.append(edit, remove);
    head.append(heading, actions);
    card.append(head);
    const day = routineTag(workout)?.day;
    if (day) card.append(make('p', routineLabel(day), 'muted'));

    if (workout.notes) card.append(make('p', workout.notes, 'workout-note'));
    if (workout.sets.length) {
      const sets = make('ul', undefined, 'logged-sets');
      const summaries = [];
      for (const set of workout.sets) {
        const load = set.weight + ' ' + set.unit + (set.per_side ? ' per side' : '');
        const reps = repLabel(set);
        const last = summaries.at(-1);
        if (set.routine && last?.routine && last.machine === set.machine && last.load === load && last.reps === reps) {
          last.count += 1;
        } else {
          summaries.push({ machine: set.machine, load, reps, routine: Boolean(set.routine), count: 1 });
        }
      }
      for (const summary of summaries) {
        const item = make('li');
        const detail = summary.routine
          ? summary.count + ' × ' + summary.reps + ' · ' + summary.load
          : summary.load + ' × ' + summary.reps;
        item.append(make('span', summary.machine), make('span', detail));
        sets.append(item);
      }
      card.append(sets);
    } else {
      card.append(make('p', 'Attendance logged', 'muted'));
    }
    list.append(card);
  }
}

function setWorkouts(rows) {
  workouts = [...rows].sort((a, b) => b.workout_date.localeCompare(a.workout_date) || b.id.localeCompare(a.id));
  const names = new Map();
  for (const workout of workouts) {
    for (const set of workout.sets) {
      const key = machineKey(set.machine);
      if (!names.has(key)) names.set(key, set.machine);
    }
  }
  const defaults = ['Leg press', 'Chest press', 'Lat pulldown', 'Seated row', 'Leg curl', 'Shoulder press'];
  for (const name of defaults) {
    const key = machineKey(name);
    if (!names.has(key)) names.set(key, name);
  }
  element('machine-suggestions').replaceChildren(...[...names.values()]
    .sort((a, b) => a.localeCompare(b)).map(name => new Option(name, name)));
  renderHistory();
  renderProgress();
  const days = daysThisWeek(workouts);
  element('weekly-goal').textContent = 'This week: ' + days + ' of ' + weeklyGoal + ' gym days';
  if (editor && !editor.revision && !draftChanged) {
    showLogMode(String(nextRoutineDay(workouts, dateInput.value)));
  }
  for (const card of exercises.children) exerciseFields.get(card).update();
  for (const row of setList.children) setReference(row);
}

function monthAt(month, offset) {
  const date = new Date(month + '-01T12:00:00');
  date.setMonth(date.getMonth() + offset);
  return date.getFullYear() > 9999 ? '9999-12' : localDate(date).slice(0, 7);
}

function monthBounds(currentMonth) {
  const start = monthAt(currentMonth, -11);
  const first = workouts.at(-1)?.workout_date.slice(0, 7);
  const last = workouts[0]?.workout_date.slice(0, 7);
  return {
    earliest: first && first < start ? first : start,
    latest: last && last > currentMonth ? last : currentMonth,
  };
}

function moveCalendarMonth(direction) {
  const { earliest, latest } = monthBounds(localDate().slice(0, 7));
  const month = monthAt(selectedMonth, direction * calendarMonths);
  selectedMonth = month < earliest ? earliest : month > latest ? latest : month;
  renderAttendance();
}

function gymDaysLabel(count) {
  return count + (count === 1 ? ' gym day' : ' gym days');
}

function calendarPanel(month, { count, offset, days }, compact) {
  const panel = make('div', undefined, 'calendar-panel');
  const headingId = compact ? 'calendar-month-' + month : 'attendance-month';
  if (compact) {
    const heading = make('h4', dateLabel(month + '-01', shortMonthOptions));
    heading.id = headingId;
    const header = make('div', undefined, 'calendar-panel-heading');
    const total = make('span', count + (count === 1 ? ' day' : ' days'), 'calendar-panel-count');
    header.append(heading, total);
    panel.append(header);
  }
  const week = make('div', undefined, 'calendar-grid calendar-weekdays');
  week.setAttribute('aria-hidden', 'true');
  week.append(...weekdays[compact ? 1 : 0].map(day => make('span', day)));
  const calendar = make('ul', undefined, 'calendar-grid calendar-days');
  calendar.setAttribute('aria-labelledby', headingId);
  calendar.append(...days.map(({ day, date, visited, today }) => {
    const cell = make('li', undefined, 'calendar-day');
    if (day === 1) cell.style.gridColumnStart = offset + 1;
    if (visited) cell.classList.add('visited');
    const time = make('time');
    const number = make('span', day);
    number.setAttribute('aria-hidden', 'true');
    time.dateTime = date;
    if (today) time.setAttribute('aria-current', 'date');
    time.append(number, make('span', dateLabel(date, { weekday: 'long', day: 'numeric', ...monthOptions })
      + (visited ? ', gym day' : ', no visit logged'), 'sr-only'));
    cell.append(time);
    return cell;
  }));
  panel.append(week, calendar);
  return panel;
}

function renderAttendance() {
  const today = localDate();
  const currentMonth = today.slice(0, 7);
  const { earliest, latest } = monthBounds(currentMonth);
  if (selectedMonth < earliest || selectedMonth > latest) selectedMonth = currentMonth;
  const compact = calendarMonths === 12;
  const firstMonth = monthAt(selectedMonth, 1 - calendarMonths);
  const months = Array.from({ length: calendarMonths }, (_, index) => monthAt(firstMonth, index));
  const calendars = months.map(month => attendanceMonth(workouts, month, today));
  const lastLabel = dateLabel(selectedMonth + '-01', compact ? shortMonthOptions : monthOptions);
  element('attendance-month').textContent = compact
    ? dateLabel(firstMonth + '-01', shortMonthOptions) + ' – ' + lastLabel
    : lastLabel;
  element('attendance-count').textContent = gymDaysLabel(calendars.reduce((sum, calendar) => sum + calendar.count, 0));
  const previous = element('previous-month');
  const next = element('next-month');
  previous.disabled = firstMonth <= earliest;
  next.disabled = selectedMonth >= latest;
  previous.setAttribute('aria-label', compact ? 'Previous 12 months' : 'Previous month');
  next.setAttribute('aria-label', compact ? 'Next 12 months' : 'Next month');
  element('progress-reports').classList.toggle('wide-calendar', compact);
  highlightChoice(calendarRange, String(calendarMonths));
  element('attendance-calendars').replaceChildren(...months.map((month, index) =>
    calendarPanel(month, calendars[index], compact)));
  element('attendance-overview').hidden = compact;
  if (compact) return;
  element('attendance-totals').replaceChildren(...monthlyAttendance(workouts).map(month => {
    const item = make('li');
    item.append(make('span', month.name), make('strong', month.days));
    item.setAttribute('aria-label', month.fullName + ', ' + gymDaysLabel(month.days));
    return item;
  }));
}

function highlightChoice(group, value) {
  for (const button of group.children) button.setAttribute('aria-pressed', String(button.value === value));
}

function choice(label, value, action) {
  const button = make('button', label, 'secondary');
  button.type = 'button';
  button.value = value;
  button.addEventListener('click', action);
  return button;
}

function renderProgress() {
  renderAttendance();
  seriesByMachine = new Map();
  for (const item of machineSeries(workouts)) {
    const key = machineKey(item.name);
    if (!seriesByMachine.has(key)) seriesByMachine.set(key, []);
    seriesByMachine.get(key).push(item);
  }
  const other = [...seriesByMachine].filter(([key]) => !rotationMachineKeys.has(key))
    .map(([key, loads]) => ({ key, name: loads[0].name, unit: 'lb' }));
  const groups = other.length
    ? [...workoutGroups, { key: 'other', label: 'Other', machines: other }]
    : workoutGroups;
  const group = groups.find(item => item.key === selectedWeightDay)
    ?? groups.find(item => item.machines.some(machine => seriesByMachine.has(machine.key)))
    ?? groups[0];
  weightDays.replaceChildren(...groups.map(item => {
    const button = choice(item.label, item.key, () => {
      selectedWeightDay = item.key;
      showWeightMachines(item);
    });
    button.setAttribute('aria-controls', 'weight-machine-panel');
    if (item.name) button.append(make('span', item.name, 'workout-group-name'));
    return button;
  }));
  showWeightMachines(group);
}

function showWeightMachines(group) {
  highlightChoice(weightDays, group.key);
  element('weight-group-title').textContent = group.label + ' machines';
  const machine = group.machines.find(item => item.key === selectedWeightMachine)
    ?? group.machines.find(item => seriesByMachine.has(item.key))
    ?? group.machines[0];
  weightMachines.replaceChildren(...group.machines.map(item => choice(item.name, item.key, () => {
    selectedWeightDay = group.key;
    selectedWeightMachine = item.key;
    showWeightMachine(item);
  })));
  showWeightMachine(machine);
}

function showWeightMachine(machine) {
  highlightChoice(weightMachines, machine.key);
  const title = element('weight-machine-title');
  if (title.textContent !== machine.name) title.textContent = machine.name;
  const loads = seriesByMachine.get(machine.key) ?? [];
  const previousUnit = activeWeightSeries && machineKey(activeWeightSeries.name) === machine.key
    ? activeWeightSeries.unit : null;
  const selected = loads.find(item => item.unit === previousUnit)
    ?? loads.find(item => item.unit === machine.unit)
    ?? loads[0];
  weightUnits.hidden = loads.length < 2;
  weightUnits.replaceChildren(...loads.map(item => choice(item.unit, item.unit, () => selectWeightSeries(item))));
  const empty = element('empty-weights');
  empty.hidden = loads.length > 0;
  element('weight-content').hidden = loads.length === 0;
  selectWeightSeries(selected);
}

function selectWeightSeries(selected) {
  activeWeightSeries = selected;
  highlightChoice(weightUnits, selected?.unit);
  renderWeightDetails();
}

function renderWeightDetails() {
  const selected = activeWeightSeries;
  if (!selected) return;
  const { points, unit, name } = selected;
  const first = points[0];
  const latest = points.at(-1);
  const best = points.reduce((record, point) => point.weight >= record.weight ? point : record);
  const delta = Number((latest.weight - first.weight).toFixed(2));
  const metric = (id, value, format = weightNumber) => {
    element(id).replaceChildren(format.format(value), make('span', unit, 'metric-unit'));
  };
  metric('weight-latest', latest.weight);
  metric('weight-best', best.weight);
  element('weight-latest-date').textContent = dateLabel(latest.date);
  element('weight-best-date').textContent = dateLabel(best.date);
  const change = element('weight-change');
  if (points.length > 1) metric('weight-change', delta, signedWeight);
  else change.textContent = '—';
  change.classList.toggle('weight-gain', delta > 0);
  change.classList.toggle('weight-decline', delta < 0);
  element('weight-change-detail').textContent = points.length === 1 ? 'One logged day'
    : 'Since ' + dateLabel(first.date, { month: 'short', day: 'numeric' });
  element('weight-unit').textContent = unit;
  const describe = point => weightNumber.format(point.weight) + ' ' + unit + ' on ' + dateLabel(point.date);
  weightChart.setAttribute('aria-label', name + ' progress. Latest ' + describe(latest) + '. Best ' + describe(best) + '.');
  element('weight-table').replaceChildren(...[...points].reverse().map(point => {
    const row = make('tr');
    row.append(make('td', dateLabel(point.date)), make('td', weightNumber.format(point.weight) + ' ' + unit));
    return row;
  }));
  drawWeightChart();
}

function drawWeightChart() {
  const selected = activeWeightSeries;
  if (!selected || activeView !== 'progress' || weightChart.clientWidth < 1) return;
  const ctx = weightChart.getContext('2d');
  if (!ctx) return;
  const width = weightChart.clientWidth;
  const height = weightChart.clientHeight;
  const scale = window.devicePixelRatio || 1;
  weightChart.width = Math.round(width * scale);
  weightChart.height = Math.round(height * scale);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);

  const points = selected.points.map(point => ({
    ...point,
    time: Date.parse(point.date + 'T00:00:00Z'),
  }));
  const low = points.reduce((result, point) => Math.min(result, point.weight), Infinity);
  const high = points.reduce((result, point) => Math.max(result, point.weight), 0);
  const span = Math.max(high - low, 1);
  const roughStep = span / 3;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const step = [1, 2, 5, 10].map(value => value * magnitude).find(value => value >= roughStep);
  const min = Math.max(0, Math.floor((low - span * 0.08) / step) * step);
  const max = Math.max(min + step, Math.ceil((high + span * 0.08) / step) * step);
  const firstTime = points[0].time;
  const timeRange = points.at(-1).time - firstTime;
  const left = 49;
  const top = 16;
  const right = width - 12;
  const bottom = height - 26;
  const x = time => timeRange === 0 ? (left + right) / 2 : left + (time - firstTime) / timeRange * (right - left);
  const y = weight => bottom - (weight - min) / (max - min) * (bottom - top);

  ctx.font = '12px system-ui';
  ctx.fillStyle = '#505f54';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = '#d9e5dc';
  for (let tick = min; tick <= max + step * 0.001; tick += step) {
    const position = y(tick);
    ctx.beginPath();
    ctx.moveTo(left, position);
    ctx.lineTo(right, position);
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.fillText(Number(tick.toFixed(2)), left - 6, position);
  }
  if (points.length > 1) {
    const path = new Path2D();
    path.moveTo(x(firstTime), y(points[0].weight));
    for (const point of points.slice(1)) path.lineTo(x(point.time), y(point.weight));
    const area = new Path2D(path);
    area.lineTo(x(points.at(-1).time), bottom);
    area.lineTo(x(firstTime), bottom);
    area.closePath();
    const fill = ctx.createLinearGradient(0, top, 0, bottom);
    fill.addColorStop(0, '#89c9a87a');
    fill.addColorStop(1, '#c9e5d32b');
    ctx.fillStyle = fill;
    ctx.fill(area);
    ctx.strokeStyle = '#187044';
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    ctx.stroke(path);
  }

  if (points.length <= 60) {
    ctx.fillStyle = '#187044';
    for (const point of points.slice(0, -1)) {
      ctx.beginPath();
      ctx.arc(x(point.time), y(point.weight), 3.5, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  const latest = points.at(-1);
  ctx.beginPath();
  ctx.arc(x(latest.time), y(latest.weight), 5, 0, 2 * Math.PI);
  ctx.fillStyle = '#187044';
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#505f54';
  const labelOptions = { month: 'short', day: 'numeric', year: '2-digit' };
  if (timeRange === 0) {
    ctx.textAlign = 'center';
    ctx.fillText(dateLabel(points[0].date, labelOptions), x(firstTime), height - 10);
  } else {
    ctx.textAlign = 'left';
    ctx.fillText(dateLabel(points[0].date, labelOptions), left, height - 10);
    ctx.textAlign = 'right';
    ctx.fillText(dateLabel(points.at(-1).date, labelOptions), right, height - 10);
  }
}

function download(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = make('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function activate(user, force = false) {
  const nextId = user?.id ?? null;
  if (!force && nextId === userId) return;
  userId = nextId;
  importStatus('');
  const generation = ++session;
  element('sign-out').hidden = !user;
  notice('');
  element('app').hidden = true;
  element('startup').hidden = true;
  loadDraft();
  resetEditor(undefined, activeDraft);
  setWorkouts([]);
  showView('log', false);
  if (store.kind === 'cloud' && !user) {
    element('sign-in-panel').hidden = false;
    return;
  }

  showStartup('Opening Gym Ledger', 'Loading your workouts…');
  try {
    const rows = await store.list();
    if (generation !== session) return;
    setWorkouts(rows);
    const savedDraft = activeDraft && rows.find(row => row.id === activeDraft.id);
    if (savedDraft && draftMatchesWorkout(savedDraft)) {
      clearDraft();
      activeDraft = undefined;
      resetEditor();
      notice('Your workout was saved before you reopened Gym Ledger.');
    }
    element('startup').hidden = true;
    element('app').hidden = false;
  } catch (error) {
    if (generation !== session) return;
    if (activeDraft) {
      element('startup').hidden = true;
      element('app').hidden = false;
      notice('Your draft is available. Refresh History when you reconnect to see your previous weights.', true);
    } else {
      showStartup('Could not load workouts', error.message, true);
    }
  }
}

function draftMatchesWorkout(saved) {
  try {
    return sameWorkout(saved, workoutFromEditor());
  } catch {
    return false;
  }
}

async function initialize() {
  showStartup('Opening Gym Ledger', 'Connecting to your workout log…');
  try {
    if (!store) {
      store = await connect();
      store.watchSession?.(user => { void activate(user); });
    }
    element('mode-label').textContent = store.kind === 'local' ? 'On this computer' : 'Cloud sync';
    element('mode-label').hidden = false;
    await activate(await store.currentUser?.(), true);
  } catch (error) {
    showStartup('Could not open Gym Ledger', error.message, true);
  }
}

for (const tab of views) tab.addEventListener('click', () => showView(tab.dataset.view));
element('retry').addEventListener('click', initialize);
new ResizeObserver(drawWeightChart).observe(weightChart);
element('previous-month').addEventListener('click', () => moveCalendarMonth(-1));
element('next-month').addEventListener('click', () => moveCalendarMonth(1));
for (const button of calendarRange.children) {
  button.addEventListener('click', () => {
    const nextRange = Number(button.value);
    if (nextRange === calendarMonths) return;
    calendarMonths = nextRange;
    renderAttendance();
  });
}

element('add-set').addEventListener('click', () => {
  const last = setList.lastElementChild;
  addSet(last ? readSet(last) : { unit: workouts.find(workout => workout.sets.length)?.sets[0].unit ?? 'lb' }, true);
  changeDraft();
});

element('cancel-edit').addEventListener('click', () => {
  if (draftChanged && !window.confirm('Discard your unsaved changes?')) return;
  resetEditor(undefined, activeDraft);
  showView('history');
  notice('');
});

daySelect.replaceChildren(
  ...rotation.map(item => new Option(routineLabel(item.day), String(item.day))),
  new Option('Custom or attendance only', 'custom'),
);
daySelect.addEventListener('change', () => {
  if ((planDirty || setList.children.length > 0)
      && !window.confirm('Switch workouts and discard your exercise changes?')) {
    daySelect.value = editor.mode;
    return;
  }
  const mode = daySelect.value;
  editor.live = false;
  setList.replaceChildren();
  updateSetLabels();
  showLogMode(mode);
  changeDraft();
});
exercises.addEventListener('input', () => { planDirty = true; });
exercises.addEventListener('keydown', event => {
  if (editor.live && event.key === 'Enter' && event.target.type === 'number') event.preventDefault();
});

element('start-live').addEventListener('click', () => {
  const draft = snapshotDraft();
  editor.live = true;
  showLogMode(editor.mode, undefined, draft);
  planDirty = draft.planDirty;
  changeDraft();
  exercises.querySelector('input[type="number"]')?.focus();
});
element('discard-draft').addEventListener('click', () => {
  if (!window.confirm('Discard this workout draft and its changes?')) return;
  if (!clearDraft()) {
    notice('This browser could not remove the saved draft. Please try again.', true);
    return;
  }
  resetEditor();
  notice('');
  showView('log');
});

workoutForm.addEventListener('input', event => {
  if (event.target === daySelect) return;
  if (event.target === dateInput) {
    for (const card of exercises.children) exerciseFields.get(card).update();
    for (const row of setList.children) setReference(row);
  }
  changeDraft();
});
workoutForm.addEventListener('submit', async event => {
  event.preventDefault();
  await run(element('save-workout'), async generation => {
    workoutForm.inert = true;
    try {
      editor.loggedAt ??= new Date().toISOString();
      const workout = workoutFromEditor();
      const editing = Boolean(editor.revision);
      if (!editing) changeDraft();
      const result = editor.revision
        ? await store.update(workout, editor.revision)
        : await createWorkout(workout);
      if (generation !== session) return;
      if (!editing) {
        clearDraft();
        activeDraft = undefined;
        draftWarning = '';
      }
      setWorkouts([result, ...workouts.filter(item => item.id !== result.id)]);
      resetEditor(undefined, activeDraft);
      showView('history');
      const next = routineLabel(nextRoutineDay(workouts));
      notice(routineTag(result) ? 'Workout saved. Next: ' + next + '.' : 'Workout saved.');
    } finally {
      workoutForm.inert = false;
    }
  });
});

element('refresh').addEventListener('click', event => run(event.currentTarget, async generation => {
  const rows = await store.list();
  if (generation !== session) return;
  setWorkouts(rows);
  notice('History updated.');
}));

signInForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = signInForm.querySelector('button');
  await run(submit, async () => {
    const fields = new FormData(signInForm);
    const user = await store.signIn(fields.get('email').trim(), fields.get('password'));
    signInForm.reset();
    await activate(user);
  });
});

element('sign-out').addEventListener('click', event => {
  if (((editor.revision && draftChanged) || draftWarning)
      && !window.confirm('Sign out and discard changes that could not be saved?')) return;
  return run(event.currentTarget, async () => {
    await store.signOut();
    await activate(null);
  });
});

element('download-csv').addEventListener('click', () => {
  download('gym-ledger-' + localDate() + '.csv', '\uFEFF' + workoutCsv(workouts), 'text/csv;charset=utf-8');
});
element('download-backup').addEventListener('click', () => {
  const encoder = new TextEncoder();
  const batches = [[]];
  let bytes = 100;
  for (const workout of workouts) {
    const row = JSON.stringify(workout);
    const size = encoder.encode(row).length + 1;
    if (batches.at(-1).length >= MAX_BACKUP_WORKOUTS || bytes + size > MAX_BACKUP_BYTES) {
      batches.push([]);
      bytes = 100;
    }
    batches.at(-1).push(row);
    bytes += size;
  }
  for (const [index, batch] of batches.entries()) {
    const suffix = batches.length > 1 ? '-part-' + (index + 1) : '';
    download('gym-ledger-' + localDate() + suffix + '.json',
      '{"format":"gym-ledger","version":1,"workouts":[' + batch.join(',') + ']}', 'application/json');
  }
  if (batches.length > 1) {
    notice('Your backup has ' + batches.length + ' parts. Allow multiple downloads if your browser asks.');
  }
});
function importStatus(message, error = false) {
  const status = element('import-status');
  status.classList.toggle('import-error', error);
  status.textContent = message;
}

element('import-button').addEventListener('click', () => element('import-file').click());
element('import-file').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  return run(element('import-button'), async generation => {
    importStatus('Reading ' + file.name + '…');
    try {
      if (file.name.toLowerCase().endsWith('.csv')) {
        throw new Error('CSV is for spreadsheets. Choose a Gym Ledger JSON backup to import workouts.');
      }
      if (file.size > MAX_BACKUP_BYTES) throw new Error('This backup is too large to import in one file.');
      let original;
      try {
        original = JSON.parse(await file.text());
      } catch {
        throw new Error('Choose a valid Gym Ledger JSON backup.');
      }
      const backup = { format: 'gym-ledger', version: 1, workouts: cleanBackup(original) };
      const { imported } = await store.import(backup);
      if (generation !== session) return;

      const skipped = backup.workouts.length - imported;
      const result = 'Added ' + imported + (imported === 1 ? ' workout' : ' workouts') + ' from ' + file.name + '.';
      const duplicates = skipped ? ' Skipped ' + skipped + (skipped === 1 ? ' workout' : ' workouts') + ' already in your log.' : '';
      try {
        const rows = await store.list();
        if (generation !== session) return;
        setWorkouts(rows);
        importStatus(result + duplicates);
      } catch {
        if (generation === session) importStatus(result + duplicates + ' Open History and select Refresh to see the changes.');
      }
    } catch (error) {
      if (generation === session) importStatus(error.message || 'Could not import this file. Try again.', true);
    }
  });
});

void initialize();
