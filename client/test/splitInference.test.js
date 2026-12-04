import test from 'node:test';
import assert from 'node:assert/strict';
import { describeSplit, inferSplit, sessionLabel, splitIsUnset } from '../src/lib/splitInference.js';
import { createSeedState } from '../src/seed.js';

const ex = (name, n = 3) => ({ name, sets: Array.from({ length: n }, () => ({ weight: 50, reps: 10, spotted: false })) });
const session = (date, names, workoutName = '') => ({ date, workoutName, exercises: names.map((n) => (Array.isArray(n) ? ex(...n) : ex(n))) });

test('sessionLabel reads the day type from what was trained', () => {
  assert.equal(sessionLabel(session('2026-01-05', ['Bench Press', 'Incline Dumbbell Bench Press', 'Tricep Pushdown', 'Dumbbell Lateral Raise'])), 'Push');
  assert.equal(sessionLabel(session('2026-01-05', ['Lat Pulldown', 'Machine Row', 'Machine Reverse Fly', 'Incline Hammer Curl', 'Back Extension'])), 'Pull');
  assert.equal(sessionLabel(session('2026-01-05', ['Hack Squat', 'Seated Leg Curl', 'Seated Calf Raise', 'Cable Crunch'])), 'Legs');
  assert.equal(sessionLabel(session('2026-01-05', ['Bench Press', 'Lat Pulldown', 'Dumbbell Lateral Raise', 'Cable Bicep Curl'])), 'Upper');
  assert.equal(sessionLabel(session('2026-01-05', ['Squat', 'Bench Press', 'Barbell Row'])), 'Full Body');
  assert.equal(sessionLabel(session('2026-01-05', ['Cable Bicep Curl', 'Tricep Pushdown', 'Hammer Curl'])), 'Arms');
  assert.equal(sessionLabel(session('2026-01-05', ['Bench Press', 'Incline Bench Press', 'Machine Chest Fly'])), 'Chest');
  assert.equal(sessionLabel(session('2026-01-05', ['Cable Crunch', 'Hanging Knee Raise'])), 'Abs');
  assert.equal(sessionLabel(session('2026-01-05', ['Bench Press'], 'Chest & Tris')), 'Chest & Tris');
});

test('inferSplit: weekdays take their usual day type; one-offs and old weeks do not count', () => {
  const sessions = [];
  // An old routine, long ago, on Saturdays.
  for (const d of ['2026-06-06', '2026-06-13', '2026-06-20']) sessions.push(session(d, ['Squat', 'Leg Press', 'Leg Extension']));
  const mondays = ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'];
  for (const m of mondays) {
    const [y, mo, d] = m.split('-').map(Number);
    const at = (k) => {
      const dt = new Date(y, mo - 1, d + k);
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    };
    sessions.push(session(at(0), ['Bench Press', 'Tricep Pushdown', ['Dumbbell Lateral Raise', 2]]));
    sessions.push(session(at(1), ['Lat Pulldown', 'Machine Row', ['Incline Hammer Curl', 2]]));
    if (m !== '2026-11-16') sessions.push(session(at(2), ['Hack Squat', 'Seated Leg Curl']));
  }
  // A one-off Saturday.
  sessions.push(session('2026-11-07', ['Cable Bicep Curl', 'Tricep Pushdown']));
  sessions.sort((a, b) => (a.date < b.date ? -1 : 1));

  const plan = inferSplit(sessions);
  assert.deepEqual(plan.split, { Monday: 'Push', Tuesday: 'Pull', Wednesday: 'Legs', Thursday: 'Rest', Friday: 'Rest', Saturday: 'Rest', Sunday: 'Rest' });
  assert.deepEqual(plan.routines.Push, [
    { name: 'Bench Press', defaultSets: 3 },
    { name: 'Tricep Pushdown', defaultSets: 3 },
    { name: 'Dumbbell Lateral Raise', defaultSets: 2 },
  ]);
  assert.equal(plan.labels.get('2026-06-06'), 'Legs');
  assert.equal(plan.labels.get('2026-11-07'), 'Arms');
  assert.equal(describeSplit(plan.split), 'Mon Push · Tue Pull · Wed Legs');
  assert.equal(inferSplit([]), null);
});

test('inferSplit uses the export\'s own workout names when it has them', () => {
  const plan = inferSplit([session('2026-11-16', ['Bench Press'], 'Chest & Tris'), session('2026-11-17', ['Lat Pulldown'], 'Back')]);
  assert.equal(plan.split.Monday, 'Chest & Tris');
  assert.equal(plan.split.Tuesday, 'Back');
});

test('splitIsUnset: all rest or the untouched starter split', () => {
  assert.ok(splitIsUnset(createSeedState()));
  assert.ok(splitIsUnset({ split: {}, workouts: {} }));
  const edited = createSeedState();
  edited.workouts.Push[0].name = 'Paused Bench';
  assert.ok(!splitIsUnset(edited));
  const moved = createSeedState();
  moved.split.Saturday = 'Legs';
  assert.ok(!splitIsUnset(moved));
});
