/**
 * Working out a weekly split from imported workout history.
 *
 * Each imported session gets a day type: its own workout name when the export has one,
 * otherwise a name read from what was trained (Push, Pull, Legs, Upper, Full Body, Chest,
 * Back, Shoulders, Arms or Abs). The split puts on each weekday the day type trained there
 * most often in the last few weeks, and each day type's routine is the exercises that
 * turn up in at least half of its recent sessions, in their usual order and set count.
 *
 * Pure module (no React, no browser globals) so it can be unit tested with node:test.
 */

import { classifyExercise } from './rankingEngine.js';
import { WEEKDAYS, addDays, daysBetween, weekdayName } from './dates.js';
import { MAX_DAY_NAME, clampSets, mondayOf } from './splitDays.js';
import { SEED_STATE } from '../seed.js';

/** How many recent weeks decide the split. */
export const SPLIT_WEEKS = 8;
/** A weekday gets a day type when it was trained that way in at least this share of weeks. */
const WEEKDAY_SHARE = 0.4;
/** An exercise joins a routine when it appears in at least this share of its sessions. */
const ROUTINE_SHARE = 0.5;

const GROUP = { chest: 'push', shoulders: 'push', triceps: 'push', back: 'pull', biceps: 'pull', quads: 'legs', hamstrings: 'legs', glutes: 'legs', calves: 'legs', abs: 'abs' };
/** Shoulder / trap work that belongs on a pull day. */
const PULL_PATTERNS = new Set(['rear_delt', 'face_pull', 'shrug', 'db_shrug', 'kelso_shrug']);

const cleanName = (s) => String(s || '').trim().replace(/\s+/g, ' ');
const nameKey = (s) => cleanName(s).toLowerCase();

/** Day type for one session, or null when nothing in it ranks (cardio only). */
export function sessionLabel(session) {
  const own = cleanName(session?.workoutName);
  if (own && own.toLowerCase() !== 'rest') return own.slice(0, MAX_DAY_NAME);

  const group = { push: 0, pull: 0, legs: 0, abs: 0 };
  const muscle = {};
  for (const ex of session?.exercises || []) {
    const cls = classifyExercise(ex.name);
    if (cls.excluded || !cls.muscle) continue;
    const n = ex.sets?.length || 0;
    if (PULL_PATTERNS.has(cls.patternId)) group.pull += n;
    else {
      group[GROUP[cls.muscle]] += n;
      muscle[cls.muscle] = (muscle[cls.muscle] || 0) + n;
    }
  }
  const total = group.push + group.pull + group.legs;
  if (!total) return group.abs ? 'Abs' : null;
  if (group.legs / total >= 0.6) return 'Legs';
  if (group.legs / total > 0.25) return 'Full Body';
  const share = (m) => (muscle[m] || 0) / total;
  // Single-muscle days only when there's barely anything else (a Pull day is mostly back too).
  if (share('chest') >= 0.85) return 'Chest';
  if (share('back') >= 0.85) return 'Back';
  if (share('shoulders') >= 0.8) return 'Shoulders';
  if (share('biceps') + share('triceps') >= 0.6) return 'Arms';
  const upper = group.push + group.pull;
  if (group.push / upper >= 0.7) return 'Push';
  if (group.pull / upper >= 0.7) return 'Pull';
  return 'Upper';
}

const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

/** Exercises that make up a day type, from its sessions. */
function routineFrom(pool) {
  const byName = new Map();
  for (const s of pool) {
    const list = s.exercises;
    list.forEach((ex, i) => {
      const key = nameKey(ex.name);
      let rec = byName.get(key);
      if (!rec) {
        rec = { name: cleanName(ex.name), count: 0, pos: 0, sets: [] };
        byName.set(key, rec);
      }
      rec.count += 1;
      rec.pos += list.length > 1 ? i / (list.length - 1) : 0;
      rec.sets.push(ex.sets.length);
    });
  }
  const recs = [...byName.values()];
  const top = Math.max(...recs.map((r) => r.count));
  return recs
    .filter((r) => r.count / pool.length >= ROUTINE_SHARE || r.count === top)
    .sort((a, b) => a.pos / a.count - b.pos / b.count || b.count - a.count)
    .map((r) => ({ name: r.name, defaultSets: clampSets(median(r.sets)) }));
}

/**
 * Split for `sessions` (oldest first, as parseLiftCsv returns them):
 *   { split: { Monday: 'Push' | 'Rest', ... }, routines: { Push: [{ name, defaultSets }] },
 *     labels: Map<date, dayType> }
 * or null when the history shows no regular training day.
 */
export function inferSplit(sessions, { weeks = SPLIT_WEEKS } = {}) {
  const labelled = (sessions || []).map((s) => ({ s, label: sessionLabel(s) })).filter((x) => x.label);
  if (!labelled.length) return null;
  const labels = new Map(labelled.map((x) => [x.s.date, x.label]));

  const last = labelled.at(-1).s.date;
  const start = addDays(mondayOf(last), -7 * (weeks - 1));
  const recent = labelled.filter((x) => x.s.date >= start);
  const nWeeks = Math.round(daysBetween(mondayOf(recent[0].s.date), mondayOf(last)) / 7) + 1;

  const split = {};
  for (const day of WEEKDAYS) {
    const counts = new Map();
    for (const x of recent) if (weekdayName(x.s.date) === day) counts.set(x.label, (counts.get(x.label) || 0) + 1);
    const [label, n] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
    split[day] = label && n / nWeeks >= WEEKDAY_SHARE ? label : 'Rest';
  }

  const routines = {};
  for (const label of new Set(Object.values(split))) {
    if (label === 'Rest') continue;
    routines[label] = routineFrom(recent.filter((x) => x.label === label).map((x) => x.s));
  }
  if (!Object.keys(routines).length) return null;
  return { split, routines, labels };
}

/** "Mon Push · Tue Pull · Wed Legs" (rest days left out). */
export function describeSplit(split) {
  return WEEKDAYS.filter((d) => split[d] && split[d] !== 'Rest')
    .map((d) => `${d.slice(0, 3)} ${split[d]}`)
    .join(' · ');
}

const shape = (workouts) =>
  JSON.stringify(
    Object.entries(workouts || {})
      .map(([cat, list]) => [cat, (list || []).map((e) => [e.id, e.name, e.defaultSets])])
      .sort()
  );

/** True when My Split was never set up: every day Rest, or still the starter split. */
export function splitIsUnset(state) {
  const split = state?.split || {};
  if (WEEKDAYS.every((d) => !split[d] || split[d] === 'Rest')) return true;
  return WEEKDAYS.every((d) => split[d] === SEED_STATE.split[d]) && !Object.keys(state?.rotations || {}).length && shape(state.workouts) === shape(SEED_STATE.workouts);
}
