/**
 * Importing workout history from a CSV export (built for the Lift Off app, tolerant of
 * other gym trackers that export one row per set).
 *
 * Only what Lyft can store is kept: date, routine name, exercise, set order, weight, reps
 * and reps in reserve. Everything else (RPE, rest time, distance, notes, bodyweight, ...)
 * is ignored. Warm-up sets, cardio rows and rows without reps are skipped and counted.
 *
 * Lift Off exports every weight in pounds, whatever unit the lifter uses in the app, and
 * its header doesn't say so; set weights are converted to kg and rounded to 0.5 kg.
 *
 * Pure module (no React, no browser globals) so it can be unit tested with node:test.
 */

import { allExercises } from './history.js';
import { toKg } from './lifterProfileStore.js';
import { uid } from './storage.js';
import { scheduledFor } from './splitDays.js';
import { inferSplit, sessionLabel, splitIsUnset } from './splitInference.js';

const MAX_BYTES = 20 * 1024 * 1024;

export class CsvImportError extends Error {}

/* ------------------------------------------------------------------ */
/* CSV parsing (RFC 4180)                                               */
/* ------------------------------------------------------------------ */

/** Picks the delimiter used in the header line: comma, semicolon or tab. */
function detectDelimiter(text) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && c in counts) counts[c] += 1;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : ',';
}

/**
 * Parses CSV text into rows of trimmed strings. Handles CRLF / LF / CR line endings,
 * quoted fields with delimiters, line breaks and escaped quotes (""), a UTF-8 BOM, and
 * skips blank lines.
 */
export function parseCSV(text, delimiter) {
  let src = String(text ?? '');
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const delim = delimiter || detectDelimiter(src);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;

  const endField = () => {
    row.push(wasQuoted ? field : field.trim());
    field = '';
    wasQuoted = false;
  };
  const endRow = () => {
    endField();
    if (row.some((v) => v !== '')) rows.push(row);
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field.trim() === '') {
      // Opening quote (whitespace before it is dropped).
      field = '';
      quoted = true;
      wasQuoted = true;
    } else if (c === delim) endField();
    else if (c === '\n') endRow();
    else if (c === '\r') {
      if (src[i + 1] === '\n') i++;
      endRow();
    } else if (wasQuoted) {
      // Text after a closing quote, e.g. `"abc" ` or `"abc"def`: keep non-space characters.
      if (!/\s/.test(c)) field += c;
    } else field += c;
  }
  if (field !== '' || wasQuoted || row.length) endRow();
  return rows;
}

/* ------------------------------------------------------------------ */
/* Column detection                                                     */
/* ------------------------------------------------------------------ */

/** Header aliases, normalised (lower case, letters and digits only). First match wins. */
const COLUMNS = {
  exercise: ['exercise', 'exercisename', 'exercisetitle', 'movement', 'movementname', 'lift', 'liftname', 'name'],
  date: ['date', 'workoutdate', 'sessiondate', 'starttime', 'workoutstarttime', 'startdate', 'timestamp', 'datetime', 'start', 'day', 'performedat', 'createdat'],
  workout: ['workoutname', 'workout', 'routine', 'routinename', 'split', 'splitname', 'title', 'workouttitle', 'session', 'sessionname', 'template'],
  set: ['set', 'setnumber', 'setorder', 'setno', 'setnum', 'setindex', 'setid'],
  weight: ['weight', 'weightkg', 'weightkgs', 'weightlbs', 'weightlb', 'load', 'loadkg', 'loadlbs', 'kg', 'kgs', 'lbs', 'lb', 'resistance'],
  reps: ['reps', 'repetitions', 'rep', 'repcount', 'numreps', 'reps1'],
  unit: ['unit', 'units', 'weightunit', 'weightunits', 'unitofmeasure'],
  rir: ['rir', 'repsinreserve'],
  setType: ['settype', 'type', 'setkind', 'warmup', 'iswarmup', 'warmupset'],
  duration: ['duration', 'workoutduration'],
};

/** Lift Off's export header (its Weight column is pounds, unlabelled). */
const LIFT_OFF_HEADER = ['date', 'duration', 'workoutname', 'exercisename', 'setorder', 'weight', 'reps', 'distance', 'seconds', 'rpe', 'notes'];

/** True for a Lift Off export: its exact columns, with no unit column. */
export function isLiftOffHeader(keys) {
  return LIFT_OFF_HEADER.every((k) => keys.includes(k)) && !keys.some((k) => COLUMNS.unit.includes(k));
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Weight unit named in a header such as "Weight (lbs)" or "weight_kg". */
function headerUnit(header) {
  const h = String(header || '').toLowerCase();
  if (/\b(lbs?|pounds?)\b|_lbs?\b|lbs?\)/.test(h) || /^(weight|load)lbs?$/.test(norm(h)) || /^lbs?$/.test(norm(h))) return 'lbs';
  if (/\bkgs?\b|_kgs?\b|kgs?\)/.test(h) || /^(weight|load)kgs?$/.test(norm(h)) || /^kgs?$/.test(norm(h))) return 'kg';
  return null;
}

/** Maps Lyft fields to column indexes. Unlisted columns are simply never read. */
export function detectColumns(header) {
  const keys = header.map((h) => norm(String(h).replace(/\(.*?\)|\[.*?\]/g, '')));
  const used = new Set();
  const cols = {};
  for (const [field, aliases] of Object.entries(COLUMNS)) {
    for (const alias of aliases) {
      const i = keys.findIndex((k, idx) => k === alias && !used.has(idx));
      if (i >= 0) {
        cols[field] = i;
        used.add(i);
        break;
      }
    }
  }
  return { cols, weightUnit: cols.weight !== undefined ? headerUnit(header[cols.weight]) : null, keys };
}

/* ------------------------------------------------------------------ */
/* Values                                                               */
/* ------------------------------------------------------------------ */

const pad = (n) => String(n).padStart(2, '0');

function validYmd(y, m, d) {
  if (y < 1990 || y > new Date().getFullYear() + 1 || m < 1 || m > 12 || d < 1) return null;
  const last = new Date(y, m, 0).getDate();
  return d <= last ? `${y}-${pad(m)}-${pad(d)}` : null;
}

const YMD = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T\s])/;
const DMY = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:$|[T\s,])/;
const HAS_ZONE = /T?\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Decides D/M/Y vs M/D/Y for a whole column: any first part over 12 means day first. */
export function guessDayFirst(values, fallback = true) {
  let dayFirst = null;
  for (const v of values) {
    const m = DMY.exec(String(v || '').trim());
    if (!m) continue;
    if (Number(m[1]) > 12) return true;
    if (Number(m[2]) > 12) dayFirst = false;
  }
  return dayFirst ?? fallback;
}

/** Converts a date cell to a local YYYY-MM-DD key, or null. */
export function parseDateKey(value, dayFirst = true) {
  const s = String(value || '').trim();
  if (!s) return null;
  if (/^\d{10}(\d{3})?$/.test(s)) {
    const d = new Date(Number(s) * (s.length === 10 ? 1000 : 1));
    return Number.isNaN(d.getTime()) ? null : validYmd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  // A timestamp with a zone (2024-05-01T17:30:00Z) is converted to the local day.
  if (YMD.test(s) && HAS_ZONE.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return validYmd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  let m = YMD.exec(s);
  if (m) return validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = DMY.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return dayFirst ? validYmd(y, b, a) : validYmd(y, a, b);
  }
  // "May 1, 2024", "1 May 2024 18:00", "Wed, 01 May 2024 ..."
  const t = Date.parse(s);
  if (!Number.isNaN(t)) {
    const d = new Date(t);
    return validYmd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return null;
}

/** "102.5", "102,5", "225 lbs", "80kg" → { value, unit }; blanks and text → value null. */
export function parseWeight(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return { value: null, unit: null };
  const unit = /(lbs?|pounds?)\b/.test(s) ? 'lbs' : /kgs?\b|kilo/.test(s) ? 'kg' : null;
  s = s.replace(/[^0-9.,-]/g, '');
  if (/^-?\d+,\d+$/.test(s)) s = s.replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = parseFloat(s);
  return { value: Number.isFinite(n) && n >= 0 ? n : null, unit };
}

function parseIntish(raw) {
  const n = parseFloat(String(raw || '').replace(',', '.').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : null;
}

const unitOf = (raw) => {
  const s = norm(raw);
  if (/^(lb|lbs|pound|pounds|imperial)$/.test(s)) return 'lbs';
  if (/^(kg|kgs|kilo|kilos|kilogram|kilograms|metric)$/.test(s)) return 'kg';
  return null;
};

const isWarmup = (raw) => {
  const s = norm(raw);
  return /warm/.test(s) || s === 'w' || s === 'true' || s === 'yes' || s === '1';
};

const cleanName = (s) => String(s || '').trim().replace(/\s+/g, ' ');
const nameKey = (s) => cleanName(s).toLowerCase();
/** Imported set weights are kept to the nearest 0.5 kg. */
export const roundSetKg = (kg) => Math.round(kg * 2) / 2;

/* ------------------------------------------------------------------ */
/* CSV → sessions                                                       */
/* ------------------------------------------------------------------ */

/**
 * Reads a CSV export into workout sessions, one per date, oldest first:
 *   { sessions: [{ date, workoutName, exercises: [{ name, sets: [{ weight(kg), reps, spotted, rir? }] }] }],
 *     setCount, skipped: { warmup, noReps, badDate, noExercise }, skippedTotal,
 *     duplicates: { workouts, sets }, source: 'liftoff' | 'csv' }
 * Throws CsvImportError with a user-facing message when the file can't be used.
 *
 * Weights: a unit in the value, a unit column or a header like "Weight (lbs)" decides;
 * a Lift Off export is pounds; otherwise `unit` is assumed. Weights are stored in kg,
 * rounded to 0.5 kg. Dates like 03/04/2025 are read day-first unless the column proves
 * otherwise (a value over 12 in either place), or `preferDayFirst` is false; `dayFirst`
 * forces one reading.
 *
 * When the export has a Duration column, its Date is each workout's start time. Then a
 * workout whose every set also appears in another workout that day (logged twice, or an
 * abandoned start) is left out and counted in `duplicates`.
 */
export function parseLiftCsv(text, { unit = 'kg', dayFirst, preferDayFirst = true } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new CsvImportError('That file is empty.');
  if (text.length > MAX_BYTES) throw new CsvImportError('That file is too large to import.');
  if (text.includes('\u0000')) throw new CsvImportError("That file isn't a CSV export (it looks like a binary file).");
  const head = text.replace(/^﻿/, '').trimStart();
  if (head.startsWith('{') || head.startsWith('[')) {
    throw new CsvImportError('That looks like a JSON file. Use "Import backup" for Lyft backups, or export a CSV from Lift Off.');
  }

  const rows = parseCSV(text);
  if (rows.length < 2) throw new CsvImportError('That CSV has no workout rows to import.');
  const header = rows[0];
  const { cols, weightUnit, keys } = detectColumns(header);
  const missing = [];
  if (cols.date === undefined) missing.push('Date');
  if (cols.exercise === undefined) missing.push('Exercise');
  if (cols.weight === undefined && cols.reps === undefined) missing.push('Weight or Reps');
  if (missing.length) {
    throw new CsvImportError(
      `That CSV is missing the ${missing.join(', ')} column${missing.length > 1 ? 's' : ''}. Export your workout history from Lift Off as CSV and try again.`
    );
  }

  const liftOff = isLiftOffHeader(keys);
  const cell = (row, field) => (cols[field] === undefined ? '' : row[cols[field]] ?? '');
  const body = rows.slice(1);
  const firstDay = dayFirst ?? guessDayFirst(body.map((r) => cell(r, 'date')), preferDayFirst);
  const fileUnit = weightUnit || (liftOff ? 'lbs' : unit === 'lbs' ? 'lbs' : 'kg');

  const skipped = { warmup: 0, noReps: 0, badDate: 0, noExercise: 0 };
  /** One entry per workout: rows sharing a Date cell. */
  const workouts = new Map();
  let row = 0;

  for (const r of body) {
    row += 1;
    // A repeated header row (some exports concatenate files).
    if (norm(cell(r, 'exercise')) === keys[cols.exercise] && norm(cell(r, 'date')) === keys[cols.date]) continue;

    const name = cleanName(cell(r, 'exercise'));
    if (!name) {
      skipped.noExercise += 1;
      continue;
    }
    const rawDate = String(cell(r, 'date')).trim();
    const date = parseDateKey(rawDate, firstDay);
    if (!date) {
      skipped.badDate += 1;
      continue;
    }
    if (cols.setType !== undefined && isWarmup(cell(r, 'setType'))) {
      skipped.warmup += 1;
      continue;
    }
    const reps = parseIntish(cell(r, 'reps'));
    if (!(reps > 0)) {
      // Cardio, timed holds and empty rows have no reps to log.
      skipped.noReps += 1;
      continue;
    }
    const w = parseWeight(cell(r, 'weight'));
    const rowUnit = w.unit || unitOf(cell(r, 'unit')) || fileUnit;
    const set = { weight: w.value === null ? null : roundSetKg(toKg(w.value, rowUnit)), reps, spotted: false };
    const rir = parseIntish(cell(r, 'rir'));
    if (cols.rir !== undefined && cell(r, 'rir') !== '' && rir !== null && rir >= 0 && rir <= 5) set.rir = rir;

    let wo = workouts.get(rawDate);
    if (!wo) {
      const t = Date.parse(rawDate.replace(' ', 'T'));
      wo = { key: rawDate, date, time: Number.isNaN(t) ? null : t, row, workoutName: '', sets: [] };
      workouts.set(rawDate, wo);
    }
    if (!wo.workoutName) wo.workoutName = cleanName(cell(r, 'workout'));
    wo.sets.push({ key: nameKey(name), name, order: parseIntish(cell(r, 'set')), row, set });
  }

  // Workouts per day, in the order they were done.
  const byDate = new Map();
  for (const wo of workouts.values()) {
    if (!byDate.has(wo.date)) byDate.set(wo.date, []);
    byDate.get(wo.date).push(wo);
  }
  const duplicates = { workouts: 0, sets: 0 };
  const sigOf = (x) => `${x.key}|${x.set.weight}|${x.set.reps}`;
  const contains = (big, small) => {
    const left = new Map();
    for (const x of big.sets) left.set(sigOf(x), (left.get(sigOf(x)) || 0) + 1);
    return small.sets.every((x) => {
      const n = left.get(sigOf(x)) || 0;
      left.set(sigOf(x), n - 1);
      return n > 0;
    });
  };

  let setCount = 0;
  const sessions = [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, list]) => {
      let kept = list;
      if (cols.duration !== undefined && list.length > 1) {
        kept = [];
        for (const wo of list.slice().sort((a, b) => b.sets.length - a.sets.length || a.row - b.row)) {
          if (kept.some((k) => contains(k, wo))) {
            duplicates.workouts += 1;
            duplicates.sets += wo.sets.length;
          } else kept.push(wo);
        }
      }
      kept = kept.slice().sort((a, b) => (a.time !== null && b.time !== null ? a.time - b.time : 0) || a.row - b.row);

      const exercises = new Map();
      for (const wo of kept) {
        // Within a workout: by set number when every row of an exercise has a distinct one.
        const perEx = new Map();
        for (const x of wo.sets) {
          if (!perEx.has(x.key)) perEx.set(x.key, []);
          perEx.get(x.key).push(x);
        }
        for (const [key, xs] of perEx) {
          const orders = xs.map((x) => x.order);
          const usable = orders.every((o) => o !== null) && new Set(orders).size === orders.length;
          const sorted = usable ? xs.slice().sort((a, b) => a.order - b.order || a.row - b.row) : xs;
          if (!exercises.has(key)) exercises.set(key, { name: xs[0].name, sets: [] });
          exercises.get(key).sets.push(...sorted.map((x) => x.set));
        }
      }
      const list2 = [...exercises.values()];
      for (const ex of list2) setCount += ex.sets.length;
      return { date, workoutName: kept.find((wo) => wo.workoutName)?.workoutName || '', exercises: list2 };
    });

  const skippedTotal = Object.values(skipped).reduce((a, b) => a + b, 0);
  if (!sessions.length) {
    throw new CsvImportError(
      skippedTotal
        ? `No weight sets found: all ${skippedTotal} row${skippedTotal === 1 ? ' was' : 's were'} warm-ups, cardio or missing reps / dates.`
        : 'That CSV has no workout rows to import.'
    );
  }
  return { sessions, setCount, skipped, skippedTotal, duplicates, source: liftOff ? 'liftoff' : 'csv' };
}

/* ------------------------------------------------------------------ */
/* Sessions → Lyft state                                                */
/* ------------------------------------------------------------------ */

const hasData = (s) => s && Number.isFinite(s.reps) && s.reps > 0;
const setSig = (sets) => JSON.stringify((sets || []).filter(hasData).map((s) => [s.weight, s.reps, s.rir ?? null, !!s.spotted]));

/** Existing routine spelling for a name (any case), if there is one. */
const routineNamed = (name, workouts) => Object.keys(workouts || {}).find((c) => c.toLowerCase() === String(name).toLowerCase());

/** name key → { id, name } for every exercise Lyft knows, routines and history. */
function exerciseIndex(state) {
  const ids = new Map();
  for (const ex of allExercises(state)) if (!ids.has(nameKey(ex.name))) ids.set(nameKey(ex.name), { id: ex.id, name: ex.name });
  return ids;
}

/** The exercise a name links to, creating an id for one Lyft hasn't seen. */
function linkExercise(ids, name, result) {
  let link = ids.get(nameKey(name));
  if (!link) {
    link = { id: uid('ex'), name: cleanName(name) };
    ids.set(nameKey(name), link);
    result.exercisesCreated += 1;
  }
  return link;
}

/**
 * Routine for an imported day: the routine scheduled that weekday when the day's
 * exercises are mostly in it; otherwise the day type read from what was trained,
 * spelled like an existing routine when one matches; 'Imported' when there's neither.
 */
function categoryFor(session, label, state) {
  const scheduled = scheduledFor(state.split, state.rotations, session.date);
  const routine = scheduled !== 'Rest' ? state.workouts?.[scheduled] : null;
  if (routine?.length) {
    const names = new Set(routine.map((e) => nameKey(e.name)));
    const inRoutine = session.exercises.filter((e) => names.has(nameKey(e.name))).length;
    if (inRoutine / session.exercises.length >= 0.5) return scheduled;
  }
  if (!label) return 'Imported';
  return routineNamed(label, state.workouts) || label;
}

/**
 * Adds imported sessions to `state` (mutates it):
 * - exercises are linked to existing ones by name (any case), otherwise get a new id
 *   (they then show up as history-only exercises, like ones deleted from a routine);
 * - a date with no log gets a new one, filed under `categories[date]`;
 * - a date already logged gains the imported exercises it doesn't have, and an exercise
 *   it already has is replaced by the file's sets, so importing a corrected file fixes an
 *   earlier import. Exercises the file doesn't mention that day are left alone, and a day
 *   still filed as 'Imported' moves to its new category.
 * Returns { workouts, sets, replacedSets, unchangedSets, exercisesCreated }: `sets` counts
 * imported sets written, `replacedSets` logged sets they replaced, `unchangedSets` imported
 * sets that were already logged exactly so.
 */
export function mergeImportedSessions(state, sessions, { ids = exerciseIndex(state), categories = {}, result: shared } = {}) {
  if (!state.logs) state.logs = {};
  const result = shared || { exercisesCreated: 0 };
  Object.assign(result, { workouts: 0, sets: 0, replacedSets: 0, unchangedSets: 0 });

  for (const session of sessions) {
    const entries = session.exercises.map((ex) => {
      const link = linkExercise(ids, ex.name, result);
      return { exerciseId: link.id, name: link.name, sets: ex.sets.map((s) => ({ ...s })) };
    });
    const category = categories[session.date] || routineNamed(session.workoutName, state.workouts) || cleanName(session.workoutName).slice(0, 24) || 'Imported';

    const log = state.logs[session.date];
    let written = 0;
    if (!log) {
      state.logs[session.date] = { category, exercises: entries };
      written = entries.reduce((n, e) => n + e.sets.length, 0);
    } else {
      for (const entry of entries) {
        const existing = log.exercises.find((e) => e.exerciseId === entry.exerciseId);
        if (!existing) {
          log.exercises.push(entry);
          written += entry.sets.length;
        } else if (setSig(existing.sets) === setSig(entry.sets)) {
          result.unchangedSets += entry.sets.length;
        } else {
          result.replacedSets += (existing.sets || []).filter(hasData).length;
          existing.sets = entry.sets;
          written += entry.sets.length;
        }
      }
      if (log.category === 'Imported' && category !== 'Imported' && log.category !== category) {
        log.category = category;
        if (!written) result.workouts += 1;
      }
    }
    if (written) {
      result.workouts += 1;
      result.sets += written;
    }
  }
  return result;
}

/** Writes an inferred split into My Split (mutates `state`), reusing exercise ids by name. */
function applySplit(state, plan, ids, result) {
  if (!state.workouts) state.workouts = {};
  const names = {};
  for (const [label, list] of Object.entries(plan.routines)) {
    const name = routineNamed(label, state.workouts) || label;
    names[label] = name;
    state.workouts[name] = list.map((ex) => {
      const link = linkExercise(ids, ex.name, result);
      return { id: link.id, name: link.name, defaultSets: ex.defaultSets };
    });
  }
  state.split = Object.fromEntries(Object.entries(plan.split).map(([day, v]) => [day, v === 'Rest' ? 'Rest' : names[v]]));
  state.rotations = {};
}

/**
 * The whole CSV import (mutates `state`). `split`:
 *   'auto'    — set My Split from the file only when it was never set up (default);
 *   'replace' — always set it from the file;
 *   'keep'    — leave My Split as it is.
 * My Split comes from the file's own workout names when it has them, otherwise from what
 * was trained on each weekday (see splitInference.js).
 * Returns mergeImportedSessions' counts plus { plan, splitApplied }.
 */
export function applyCsvImport(state, parsed, { split = 'auto' } = {}) {
  const plan = inferSplit(parsed.sessions);
  const ids = exerciseIndex(state);
  const result = { exercisesCreated: 0 };
  const splitApplied = Boolean(plan && (split === 'replace' || (split === 'auto' && splitIsUnset(state))));
  if (splitApplied) applySplit(state, plan, ids, result);

  const categories = {};
  for (const s of parsed.sessions) categories[s.date] = categoryFor(s, plan?.labels.get(s.date) ?? sessionLabel(s), state);
  mergeImportedSessions(state, parsed.sessions, { ids, categories, result });
  return { ...result, plan, splitApplied };
}

/** Treats a file as CSV by its name or type. */
export function isCsvFile(file) {
  const name = String(file?.name || '').toLowerCase();
  const type = String(file?.type || '').toLowerCase();
  return name.endsWith('.csv') || type === 'text/csv' || type === 'text/comma-separated-values' || type === 'application/csv';
}
