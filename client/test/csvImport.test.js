import test from 'node:test';
import assert from 'node:assert/strict';
import { CsvImportError, applyCsvImport, detectColumns, isLiftOffHeader, mergeImportedSessions, parseCSV, parseDateKey, parseLiftCsv, parseWeight, roundSetKg } from '../src/lib/csvImport.js';
import { normalizeState } from '../src/lib/storage.js';

test('parseCSV: BOM, CRLF, quotes, escaped quotes, blank lines, whitespace', () => {
  const text = '﻿Date,Exercise,Notes\r\n2025-01-02, "Bench Press, Barbell" ,"said ""hi"""\r\n\r\n2025-01-03,Squat,"line1\nline2"\n\n';
  assert.deepEqual(parseCSV(text), [
    ['Date', 'Exercise', 'Notes'],
    ['2025-01-02', 'Bench Press, Barbell', 'said "hi"'],
    ['2025-01-03', 'Squat', 'line1\nline2'],
  ]);
});

test('parseCSV: semicolon-delimited and trailing empty field', () => {
  assert.deepEqual(parseCSV('a;b;c\n1;2;\n'), [
    ['a', 'b', 'c'],
    ['1', '2', ''],
  ]);
});

test('detectColumns: aliases, case and units in headers; extras ignored', () => {
  const { cols, weightUnit } = detectColumns(['Workout Date', 'Routine', 'Exercise Name', 'Set Order', 'Weight (lbs)', 'Repetitions', 'RPE', 'Notes']);
  assert.deepEqual(cols, { exercise: 2, date: 0, workout: 1, set: 3, weight: 4, reps: 5 });
  assert.equal(weightUnit, 'lbs');
});

test('parseDateKey / parseWeight', () => {
  assert.equal(parseDateKey('2025-03-04 18:30:00'), '2025-03-04');
  assert.equal(parseDateKey('04/03/2025', true), '2025-03-04');
  assert.equal(parseDateKey('03/04/2025', false), '2025-03-04');
  assert.equal(parseDateKey('Mar 4, 2025'), '2025-03-04');
  assert.equal(parseDateKey('2025-02-30'), null);
  assert.equal(parseDateKey('nope'), null);
  assert.deepEqual(parseWeight('225 lbs'), { value: 225, unit: 'lbs' });
  assert.deepEqual(parseWeight('102,5'), { value: 102.5, unit: null });
  assert.deepEqual(parseWeight(''), { value: null, unit: null });
});

const LIFT_UP = [
  'Date,Workout Name,Exercise Name,Set Order,Weight,Weight Unit,Reps,RPE,RIR,Rest Time,Distance,Bodyweight,Notes,Set Type',
  '2025-03-05 18:00,Push,Bench Press,2,82.5,kg,6,8,2,120,,80,"felt good, strong",Normal',
  '2025-03-05 18:00,Push,Bench Press,1,80,kg,8,7,3,120,,80,,Normal',
  '2025-03-05 18:00,Push,Bench Press,0,40,kg,10,,,60,,80,,Warmup',
  '2025-03-05 18:00,Push,"Dumbbell Press, Incline",1,60,lbs,10,,,,,,,Normal',
  '2025-03-05 18:00,Push,Treadmill,1,,,,,,,2.5,,,Normal',
  '2025-03-01 10:00,Legs,Squat,1,100,kg,5,,,,,,,Normal',
  '2025-03-01 10:00,Legs,Squat,2,100,kg,5,,,,,,,Normal',
  '',
].join('\r\n');

test('parseLiftCsv: keeps only weight sets, chronological, set order, units → kg', () => {
  const res = parseLiftCsv(LIFT_UP);
  assert.deepEqual(
    res.sessions.map((s) => s.date),
    ['2025-03-01', '2025-03-05']
  );
  const push = res.sessions[1];
  assert.equal(push.workoutName, 'Push');
  assert.deepEqual(
    push.exercises.map((e) => e.name),
    ['Bench Press', 'Dumbbell Press, Incline']
  );
  assert.deepEqual(push.exercises[0].sets, [
    { weight: 80, reps: 8, spotted: false, rir: 3 },
    { weight: 82.5, reps: 6, spotted: false, rir: 2 },
  ]);
  assert.equal(push.exercises[1].sets[0].weight, 27); // 60 lbs = 27.2 kg → nearest 0.5 kg
  assert.equal(res.setCount, 5);
  assert.deepEqual(res.skipped, { warmup: 1, noReps: 1, badDate: 0, noExercise: 0 });
  // No unsupported fields leak into sets.
  for (const s of res.sessions) for (const e of s.exercises) for (const set of e.sets) {
    assert.deepEqual(Object.keys(set).sort().filter((k) => k !== 'rir'), ['reps', 'spotted', 'weight']);
  }
});

test('parseLiftCsv: clean errors for bad files', () => {
  assert.throws(() => parseLiftCsv(''), CsvImportError);
  assert.throws(() => parseLiftCsv('{"state":{}}'), /JSON/);
  assert.throws(() => parseLiftCsv('foo,bar\n1,2\n'), /missing the Date, Exercise, Weight or Reps columns/);
  assert.throws(() => parseLiftCsv('Date,Exercise,Reps\n2025-01-01,Run,\n'), /No weight sets/);
  assert.throws(() => parseLiftCsv('\u0000\u0001PK'), CsvImportError);
});

test('mergeImportedSessions: links by name, replaces what the file covers, idempotent', () => {
  const state = normalizeState({
    split: {},
    goals: [],
    workouts: { Push: [{ id: 'bp', name: 'bench press', defaultSets: 3 }] },
    logs: {
      '2025-03-05': {
        category: 'Push',
        exercises: [
          { exerciseId: 'bp', name: 'bench press', sets: [{ weight: 70, reps: 5, spotted: false }] },
          { exerciseId: 'ohp', name: 'OHP', sets: [{ weight: 40, reps: 5, spotted: false }] },
        ],
      },
    },
  });
  const { sessions } = parseLiftCsv(LIFT_UP);
  const r1 = mergeImportedSessions(state, sessions);
  assert.equal(r1.workouts, 2);
  assert.equal(r1.replacedSets, 1); // bench on 03-05 now matches the file
  const day = state.logs['2025-03-05'];
  assert.deepEqual(day.exercises[0].sets.map((s) => s.weight), [80, 82.5]);
  assert.equal(day.exercises[0].name, 'bench press');
  assert.equal(day.exercises[1].sets[0].weight, 40); // not in the file: untouched
  assert.equal(day.exercises.length, 3);
  assert.equal(state.logs['2025-03-01'].category, 'Legs');
  assert.equal(state.logs['2025-03-01'].exercises[0].sets.length, 2);
  // Survives normalizeState (what persistence runs on load).
  assert.deepEqual(normalizeState(state).logs, state.logs);
  const r2 = mergeImportedSessions(state, sessions);
  assert.equal(r2.sets, 0);
  assert.equal(r2.replacedSets, 0);
  assert.equal(r2.unchangedSets, 5);
});

/* ---------------- Lift Off ---------------- */

const LO_HEAD = 'Date,Duration,Workout Name,Exercise Name,Set Order,Weight,Reps,Distance,Seconds,RPE,Notes';
const lo = (date, dur, ex, order, lbs, reps, notes = '') => `${date},${dur},,${ex},${order},${lbs},${reps},0,0,,${notes}`;
const D1 = '01 hours 00 minutes 00 seconds';

test('Lift Off: weights are pounds → kg, rounded to 0.5 kg', () => {
  const text = [
    LO_HEAD,
    lo('2026-10-13 17:28:29', D1, 'Lat Pulldown', 0, '130.07273468915', 12),
    lo('2026-10-13 17:28:29', D1, 'Lat Pulldown', 1, '116.84499895805', 3),
    lo('2026-10-13 17:28:29', D1, 'Incline Hammer Curl', 0, '27.557782773125', 7),
    lo('2026-10-13 17:28:29', D1, 'Pull Ups', 0, '0', 15),
    lo('2026-10-13 17:28:29', D1, 'Machine Row', 0, '181.66090404044', 10, 'Single arm'),
    '2026-10-13 17:28:29,' + D1 + ',,Running,0,0,0,1.27138176,686,,',
    lo('2025-05-15 15:57:51', D1, 'Bench Press', 0, '88.2', 9),
  ].join('\n');
  const res = parseLiftCsv(text, { unit: 'kg' });
  assert.equal(res.source, 'liftoff');
  const day = res.sessions.find((s) => s.date === '2026-10-13');
  const w = Object.fromEntries(day.exercises.map((e) => [e.name, e.sets.map((s) => s.weight)]));
  assert.deepEqual(w['Lat Pulldown'], [59, 53]);
  assert.deepEqual(w['Incline Hammer Curl'], [12.5]);
  assert.deepEqual(w['Pull Ups'], [0]);
  assert.deepEqual(w['Machine Row'], [82.5]); // 82.4 kg → nearest 0.5
  assert.equal(res.sessions[0].exercises[0].sets[0].weight, 40); // 88.2 lbs = 40.007 kg
  assert.equal(res.skipped.noReps, 1);
  // Same result whatever unit the lifter's profile uses.
  assert.deepEqual(parseLiftCsv(text, { unit: 'lbs' }).sessions, res.sessions);
});

test('Lift Off header detection; a labelled unit still wins', () => {
  assert.ok(isLiftOffHeader(detectColumns(LO_HEAD.split(',')).keys));
  assert.ok(!isLiftOffHeader(detectColumns('Date,Workout Name,Exercise Name,Set Order,Weight,Weight Unit,Reps'.split(',')).keys));
  const kg = parseLiftCsv([LO_HEAD, lo('2026-01-05 10:00:00', D1, 'Bench Press', 0, '100 kg', 5)].join('\n'));
  assert.equal(kg.sessions[0].exercises[0].sets[0].weight, 100);
  assert.equal(roundSetKg(41.25), 41.5);
  assert.equal(roundSetKg(40.007), 40);
});

test('Lift Off: workouts logged twice, or abandoned inside another, are left out', () => {
  const rowsOf = (time, dur) => [
    lo(`2026-09-14 ${time}`, dur, 'Tricep Pushdown', 0, '110.2311310925', 15),
    lo(`2026-09-14 ${time}`, dur, 'Tricep Pushdown', 1, '88.184904874', 8),
    lo(`2026-09-14 ${time}`, dur, 'Dumbbell Bench Press', 0, '55.11556554625', 8),
  ];
  const text = [
    LO_HEAD,
    ...rowsOf('18:40:19', '03 hours 20 minutes 31 seconds'),
    ...rowsOf('15:19:49', '03 hours 20 minutes 30 seconds'),
    // Abandoned start on another day, repeated in the full workout.
    lo('2025-05-15 15:52:56', '00 hours 00 minutes 00 seconds', 'Bench Press', 0, '88.2', 9),
    lo('2025-05-15 15:57:51', D1, 'Bent Over Row', 0, '33.1', 18),
    lo('2025-05-15 15:57:51', D1, 'Bench Press', 0, '88.2', 9),
    lo('2025-05-15 15:57:51', D1, 'Bench Press', 1, '88.2', 9),
    // Two different workouts on one day are both kept, earlier one first.
    lo('2026-09-20 18:00:00', D1, 'Leg Extension', 0, '110.2311310925', 12),
    lo('2026-09-20 09:00:00', D1, 'Leg Extension', 0, '88.184904874', 10),
    lo('2026-09-20 09:00:00', D1, 'Seated Leg Curl', 0, '88.184904874', 10),
  ].join('\n');
  const res = parseLiftCsv(text);
  assert.deepEqual(res.duplicates, { workouts: 2, sets: 4 });
  const byDate = Object.fromEntries(res.sessions.map((s) => [s.date, s]));
  assert.deepEqual(byDate['2026-09-14'].exercises.map((e) => [e.name, e.sets.length]), [['Tricep Pushdown', 2], ['Dumbbell Bench Press', 1]]);
  assert.deepEqual(byDate['2025-05-15'].exercises.map((e) => [e.name, e.sets.length]), [['Bent Over Row', 1], ['Bench Press', 2]]);
  assert.deepEqual(byDate['2026-09-20'].exercises[0].sets.map((s) => s.weight), [40, 50]);
});

test('Without a Duration column, rows sharing a date are never treated as duplicates', () => {
  const text = ['Date,Exercise,Weight,Reps', '2026-01-05 10:00:01,Squat,100,5', '2026-01-05 10:03:00,Squat,100,5'].join('\n');
  assert.equal(parseLiftCsv(text).sessions[0].exercises[0].sets.length, 2);
});

/* ---------------- Re-import + split ---------------- */

/** Four weeks of Mon Push / Tue Pull / Wed Legs / Thu Push / Fri Pull, Lift Off format. */
function pplWeeks(mondays) {
  const day = {
    0: [['Incline Dumbbell Bench Press', 3, '55.11556554625'], ['Tricep Pushdown', 3, '66.1386786555'], ['Dumbbell Lateral Raise', 2, '22.0462262185']],
    1: [['Lat Pulldown', 3, '130.07273468915'], ['Machine Row', 2, '160.93745139505'], ['Incline Hammer Curl', 2, '27.557782773125']],
    2: [['Hack Squat', 3, '220.462262185'], ['Seated Leg Curl', 2, '110.2311310925'], ['Seated Calf Raise', 2, '88.184904874']],
  };
  const plan = [[0, 'Push'], [1, 'Pull'], [2, 'Legs'], [3, 'Push'], [4, 'Pull']];
  const rows = [LO_HEAD];
  for (const monday of mondays) {
    for (const [offset, kind] of plan) {
      const d = new Date(`${monday}T12:00:00`);
      d.setDate(d.getDate() + offset);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      for (const [name, sets, lbs] of day[{ Push: 0, Pull: 1, Legs: 2 }[kind]]) {
        for (let i = 0; i < sets; i++) rows.push(lo(`${key} 18:00:00`, D1, name, i, lbs, 10));
      }
    }
  }
  return rows.join('\n');
}
const WEEKS = ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'];

test('applyCsvImport: sets up an unset split and files each day under its routine', () => {
  const state = normalizeState({ split: {}, goals: [], workouts: { Push: [], Pull: [], Legs: [] }, logs: {} });
  const parsed = parseLiftCsv(pplWeeks(WEEKS));
  const r = applyCsvImport(state, parsed);
  assert.ok(r.splitApplied);
  assert.deepEqual(state.split, { Monday: 'Push', Tuesday: 'Pull', Wednesday: 'Legs', Thursday: 'Push', Friday: 'Pull', Saturday: 'Rest', Sunday: 'Rest' });
  assert.deepEqual(state.workouts.Pull.map((e) => [e.name, e.defaultSets]), [['Lat Pulldown', 3], ['Machine Row', 2], ['Incline Hammer Curl', 2]]);
  assert.equal(state.logs['2026-11-17'].category, 'Pull');
  assert.equal(state.logs['2026-11-18'].category, 'Legs');
  // Routine and history share exercise ids, so ranks and history line up.
  const pulldownId = state.workouts.Pull[0].id;
  assert.equal(state.logs['2026-11-17'].exercises[0].exerciseId, pulldownId);
  assert.deepEqual(state.logs['2026-11-17'].exercises[0].sets.map((s) => s.weight), [59, 59, 59]);
  assert.equal(normalizeState(state).split.Wednesday, 'Legs');
});

test('applyCsvImport: a set-up split is kept unless replacing; days follow its routines', () => {
  const custom = () =>
    normalizeState({
      goals: [],
      split: { Monday: 'Upper A', Tuesday: 'Back Day', Wednesday: 'Rest', Thursday: 'Rest', Friday: 'Rest', Saturday: 'Rest', Sunday: 'Rest' },
      workouts: {
        'Upper A': [{ id: 'x1', name: 'Incline Dumbbell Bench Press', defaultSets: 3 }, { id: 'x2', name: 'Tricep Pushdown', defaultSets: 3 }],
        'Back Day': [{ id: 'x3', name: 'Lat Pulldown', defaultSets: 3 }],
      },
      logs: {},
    });
  const parsed = parseLiftCsv(pplWeeks(WEEKS));
  const kept = custom();
  const r = applyCsvImport(kept, parsed, { split: 'keep' });
  assert.equal(r.splitApplied, false);
  assert.equal(kept.split.Monday, 'Upper A');
  assert.equal(kept.logs['2026-11-16'].category, 'Upper A'); // Monday's routine matches
  assert.equal(kept.logs['2026-11-17'].category, 'Pull'); // only 1 of 3 exercises in Back Day
  assert.equal(kept.logs['2026-11-16'].exercises[0].exerciseId, 'x1');

  const replaced = custom();
  applyCsvImport(replaced, parsed, { split: 'replace' });
  assert.equal(replaced.split.Monday, 'Push');
  assert.ok(replaced.workouts['Upper A']); // other routines stay
  assert.equal(replaced.workouts.Push[0].id, 'x1');
});

test('Re-importing a fixed file repairs an earlier import that stored pounds as kg', () => {
  const state = normalizeState({
    split: {},
    goals: [],
    workouts: {},
    logs: {
      '2026-11-17': {
        category: 'Imported',
        exercises: [
          { exerciseId: 'ex-old', name: 'Lat Pulldown', sets: [130.0727, 130.0727, 130.0727].map((weight) => ({ weight, reps: 10, spotted: false })) },
          { exerciseId: 'ex-tp', name: 'Tricep Pushdown', sets: Array.from({ length: 6 }, () => ({ weight: 66.1387, reps: 10, spotted: false })) },
        ],
      },
    },
  });
  const r = applyCsvImport(state, parseLiftCsv(pplWeeks(WEEKS)), { split: 'keep' });
  const day = state.logs['2026-11-17'];
  assert.equal(day.category, 'Pull');
  assert.deepEqual(day.exercises[0].sets.map((s) => s.weight), [59, 59, 59]);
  assert.equal(day.exercises[0].exerciseId, 'ex-old');
  assert.equal(day.exercises[1].sets.length, 6); // not in the file that day: left alone
  assert.equal(r.replacedSets, 3);
  const again = applyCsvImport(state, parseLiftCsv(pplWeeks(WEEKS)), { split: 'keep' });
  assert.equal(again.sets, 0);
});
