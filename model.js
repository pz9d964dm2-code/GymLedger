export const MAX_SETS = 100;
export const MAX_BACKUP_WORKOUTS = 1000;
export const MAX_BACKUP_BYTES = 7_500_000;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function isId(value) {
  return typeof value === 'string' && uuidPattern.test(value);
}

export function isRevision(value) {
  return Number.isInteger(value) && value >= 1 && value < 2147483647;
}

export function localDate(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

export function dateLabel(value, options = { month: 'short', day: 'numeric', year: 'numeric' }) {
  return new Date(value + 'T12:00:00').toLocaleDateString(undefined, options);
}

export function cleanWorkout(value) {
  if (!value || !isId(value.id)) throw new Error('This workout has an invalid ID.');

  const date = value.workout_date;
  const parsed = typeof date === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)
    ? new Date(date + 'T00:00:00Z')
    : new Date(NaN);
  if (Number.isNaN(parsed.getTime()) || date < '1900-01-01' || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('Choose a valid workout date.');
  }

  const notes = value.notes;
  if (typeof notes !== 'string' || notes.length > 500 || notes.includes('\0')) {
    throw new Error('Notes must be 500 characters or fewer.');
  }
  if (!Array.isArray(value.sets) || value.sets.length > MAX_SETS) {
    throw new Error('A workout can have up to 100 sets.');
  }

  const sets = value.sets.map((set, index) => {
    const label = 'Set ' + (index + 1);
    const machine = typeof set?.machine === 'string' ? set.machine.trim().replace(/\s+/g, ' ') : '';
    if (!machine || machine.length > 80 || machine.includes('\0')) {
      throw new Error(label + ' needs a machine name of up to 80 characters.');
    }
    const { weight, reps, unit } = set;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 9999
        || Math.abs(weight * 100 - Math.round(weight * 100)) > 0.0000001) {
      throw new Error(label + ' needs a weight between 0 and 9,999 with up to two decimal places.');
    }
    if (!Number.isInteger(reps) || reps < 1 || reps > 999) {
      throw new Error(label + ' needs between 1 and 999 reps.');
    }
    if (unit !== 'lb' && unit !== 'kg') throw new Error(label + ' needs a valid weight unit.');
    const result = { machine, weight, reps, unit };
    if (set.per_side === true) result.per_side = true;
    if (set.routine) {
      const { day, rep_max, logged_at } = set.routine;
      if (!Number.isInteger(day) || day < 1 || day > 3
          || !Number.isInteger(rep_max) || rep_max < reps || rep_max > 999
          || typeof logged_at !== 'string'
          || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(logged_at)
          || !Number.isFinite(Date.parse(logged_at))) {
        throw new Error(label + ' has invalid rotation information.');
      }
      result.routine = { day, rep_max, logged_at };
    }
    return result;
  });

  return { id: value.id, workout_date: date, notes: notes.trim(), sets };
}

export function cleanBackup(backup) {
  if (backup?.format !== 'gym-ledger' || backup.version !== 1 || !Array.isArray(backup.workouts)) {
    throw new Error('Choose a Gym Ledger JSON backup.');
  }
  if (backup.workouts.length > MAX_BACKUP_WORKOUTS) {
    throw new Error('A single import can contain up to 1,000 workouts.');
  }
  const seen = new Set();
  return backup.workouts.map(value => {
    const workout = cleanWorkout(value);
    if (seen.has(workout.id)) throw new Error('This backup contains a duplicate workout ID.');
    seen.add(workout.id);
    return workout;
  });
}

export function machineKey(name) {
  return name.normalize('NFKC').toLowerCase();
}

export function machineSeries(workouts) {
  const byMachine = new Map();
  for (const workout of workouts) {
    for (const set of workout.sets) {
      const unit = set.unit + (set.per_side ? ' per side' : '');
      const key = JSON.stringify([machineKey(set.machine), unit]);
      if (!byMachine.has(key)) {
        byMachine.set(key, { name: set.machine, unit, dates: new Map() });
      }
      const dates = byMachine.get(key).dates;
      dates.set(workout.workout_date, Math.max(dates.get(workout.workout_date) ?? 0, set.weight));
    }
  }
  return [...byMachine.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.unit.localeCompare(b.unit))
    .map(series => ({
      name: series.name,
      unit: series.unit,
      points: [...series.dates]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, weight]) => ({ date, weight })),
    }));
}

export function monthlyAttendance(workouts, today = new Date()) {
  const days = new Set(workouts.map(workout => workout.workout_date));
  const buckets = new Map();
  for (const day of days) {
    const month = day.slice(0, 7);
    buckets.set(month, (buckets.get(month) ?? 0) + 1);
  }
  return Array.from({ length: 6 }, (_, index) => {
    const month = new Date(today.getFullYear(), today.getMonth() - 5 + index, 1);
    const key = localDate(month).slice(0, 7);
    return {
      key,
      name: month.toLocaleDateString(undefined, { month: 'short' }),
      fullName: month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
      days: buckets.get(key) ?? 0,
    };
  });
}

export function attendanceMonth(workouts, month, today = localDate()) {
  const start = new Date(month + '-01T12:00:00');
  const lastDay = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
  const visits = new Set(workouts.map(workout => workout.workout_date).filter(date => date.startsWith(month + '-')));
  return {
    offset: (start.getDay() + 6) % 7,
    count: visits.size,
    days: Array.from({ length: lastDay }, (_, index) => {
      const day = index + 1;
      const date = month + '-' + String(day).padStart(2, '0');
      return { day, date, visited: visits.has(date), today: date === today };
    }),
  };
}

export function repLabel(set) {
  const max = set.routine?.rep_max;
  return max && max !== set.reps ? set.reps + '–' + max : String(set.reps);
}

export function workoutCsv(workouts) {
  const quote = value => {
    const text = String(value);
    const safe = /^[\s]*[=+\-@\t\r\n]/.test(text) || /^[\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + safe.replace(/"/g, '""') + '"';
  };
  const rows = ['Date,Machine,Weight,Unit,Reps,Notes,Workout ID,Per Side,Rotation Day'];
  for (const workout of workouts) {
    for (const set of workout.sets.length ? workout.sets : [null]) {
      const fields = [workout.workout_date, set?.machine ?? '', set?.weight ?? '',
        set?.unit ?? '', set ? repLabel(set) : '', workout.notes, workout.id, set?.per_side ? 'Yes' : '', set?.routine?.day ?? ''];
      rows.push(fields.map(quote).join(','));
    }
  }
  return rows.join('\r\n') + '\r\n';
}
