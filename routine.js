import { localDate, machineKey } from './model.js';

export const weeklyGoal = 5;
export const setsPerExercise = 3;
export const repsPerSet = 10;

export const rotation = [
  {
    day: 1,
    name: 'Chest & Triceps',
    exercises: [
      { name: 'Incline chest press machine', weight: 55, perSide: true },
      { name: 'Chest press machine', weight: 100 },
      { name: 'Pec deck machine', weight: 115 },
      { name: 'Overhead cable triceps extension', weight: 25 },
      { name: 'Triceps pushdown machine', weight: 145 },
    ],
  },
  {
    day: 2,
    name: 'Back & Biceps',
    exercises: [
      { name: 'Lat pulldown', weight: 130 },
      { name: 'Seated row machine', weight: 120 },
      { name: 'Biceps curl machine', weight: 75 },
      { name: 'Rope cable hammer curl', weight: 50 },
      { name: 'Rear delt fly machine', weight: 110 },
    ],
  },
  {
    day: 3,
    name: 'Shoulders & Arms',
    exercises: [
      { name: 'Shoulder press machine', weight: 65 },
      { name: 'Lateral raise machine', weight: 75 },
      { name: 'Chest-supported row machine', weight: 70, perSide: true },
      { name: 'Cable shrug', weight: 80, optional: true, alternative: 'Machine shrug' },
    ],
  },
];

export function routineLabel(day) {
  const entry = rotation.find(item => item.day === day);
  return entry ? 'Day ' + entry.day + ' · ' + entry.name : '';
}

export function routineTag(workout) {
  return workout.sets.find(set => set.routine)?.routine;
}

function recentWorkouts(workouts, through) {
  return workouts.filter(workout => workout.workout_date <= through).sort((a, b) =>
    b.workout_date.localeCompare(a.workout_date)
    || (routineTag(b)?.logged_at ?? '').localeCompare(routineTag(a)?.logged_at ?? '')
    || b.id.localeCompare(a.id));
}

export function nextRoutineDay(workouts, through = localDate()) {
  const latest = recentWorkouts(workouts, through).find(routineTag);
  return latest ? routineTag(latest).day % rotation.length + 1 : 1;
}

export function priorLoad(workouts, name, unit, perSide, through, excludeId) {
  const key = machineKey(name.trim());
  if (!key) return undefined;
  for (const workout of recentWorkouts(workouts, through)) {
    if (workout.id === excludeId) continue;
    const match = workout.sets.findLast(set =>
      machineKey(set.machine) === key
      && set.unit === unit
      && Boolean(set.per_side) === Boolean(perSide));
    if (match) return { weight: match.weight, date: workout.workout_date };
  }
  return undefined;
}

export function daysThisWeek(workouts, today = new Date()) {
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (today.getDay() + 6) % 7);
  const start = localDate(monday);
  const end = localDate(today);
  return new Set(workouts.map(workout => workout.workout_date).filter(date => date >= start && date <= end)).size;
}
