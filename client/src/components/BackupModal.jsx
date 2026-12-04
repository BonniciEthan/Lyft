import { useEffect, useRef, useState } from 'react';
import { Modal } from './Modal.jsx';
import { DownloadIcon, UploadIcon } from './Icons.jsx';
import { BackupError, backupFileName, buildBackup, isEmptySummary, parseBackup, summarizeState } from '../lib/backup.js';
import { getLastBackupAt, readFileText, saveBackupFile, setLastBackupAt } from '../lib/backupFile.js';
import { readCache } from '../lib/openFoodFactsService.js';
import { CsvImportError, applyCsvImport, isCsvFile, parseLiftCsv } from '../lib/csvImport.js';
import { describeSplit, splitIsUnset } from '../lib/splitInference.js';
import { normalizeProfile } from '../lib/lifterProfileStore.js';
import { formatShortDate, todayKey, toKey, daysBetween } from '../lib/dates.js';
import { IS_LOCAL } from '../edition.js';

export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function summaryText(s) {
  const parts = [];
  if (s.workoutDays) parts.push(plural(s.workoutDays, 'workout day'));
  if (s.foodDays) parts.push(plural(s.foodDays, 'food day'));
  if (s.customFoods) parts.push(plural(s.customFoods, 'custom food'));
  if (s.savedMeals) parts.push(plural(s.savedMeals, 'saved meal'));
  if (s.bodyweightEntries) parts.push(plural(s.bodyweightEntries, 'bodyweight entry').replace('entrys', 'entries'));
  return parts.length ? parts.join(' · ') : 'No logged data yet';
}

function lastBackupLabel(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never';
  const days = daysBetween(toKey(d), todayKey());
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return `${days} days ago`;
}

const CSV_ACCEPT = '.csv,text/csv,text/comma-separated-values,application/csv,application/vnd.ms-excel';
const deepCopy = (v) => JSON.parse(JSON.stringify(v));

/** D/M/Y unless the device is set to US English (M/D/Y); only used when the file is ambiguous. */
const localeDayFirst = () => {
  try {
    return !/^en-US$/i.test(navigator.language || '');
  } catch {
    return true;
  }
};

export function BackupModal({ open, onClose, state, onImport, onImportCsv, askConfirm, toast }) {
  const fileRef = useRef(null);
  const csvRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lastAt, setLastAt] = useState(getLastBackupAt());

  useEffect(() => {
    if (open) {
      setError('');
      setLastAt(getLastBackupAt());
    }
  }, [open]);

  const summary = summarizeState(state);

  const doExport = async () => {
    setBusy(true);
    setError('');
    try {
      const data = buildBackup(state, { appVersion: APP_VERSION, edition: IS_LOCAL ? 'local' : 'server', barcodeCache: readCache() });
      const result = await saveBackupFile(backupFileName(), JSON.stringify(data));
      if (result !== 'cancelled') {
        setLastBackupAt();
        setLastAt(getLastBackupAt());
        toast(result === 'downloaded' ? 'Backup downloaded' : 'Backup ready, choose where to save it');
      }
    } catch (err) {
      setError(`Could not export the backup (${err?.message || 'unknown error'}).`);
    } finally {
      setBusy(false);
    }
  };

  const doCsvImport = async (file) => {
    if (!file) return;
    setError('');
    let parsed;
    let preview;
    const unset = splitIsUnset(state);
    try {
      parsed = parseLiftCsv(await readFileText(file), { unit: normalizeProfile(state.profile).unit, preferDayFirst: localeDayFirst() });
      // Dry run on a copy so the confirmation shows what will really change.
      preview = applyCsvImport(deepCopy(state), parsed, { split: unset ? 'auto' : 'keep' });
    } catch (err) {
      setError(err instanceof CsvImportError ? err.message : 'Could not read that file. Make sure it is a CSV export.');
      return;
    }
    const splitText = preview.plan ? describeSplit(preview.plan.split) : '';
    // Only offer the file's split when it differs from the one already set up.
    const offerSplit = !unset && Boolean(splitText) && splitText !== describeSplit(state.split);
    if (!preview.sets && !preview.workouts && !preview.splitApplied && !offerSplit) {
      setError(`Nothing new to import: all ${plural(parsed.setCount, 'set')} in that file are already logged.`);
      return;
    }
    onClose();
    const first = parsed.sessions[0].date;
    const last = parsed.sessions[parsed.sessions.length - 1].date;
    const range = `${formatShortDate(first)}${first === last ? '' : ` to ${formatShortDate(last)}`}`;
    const lines = [];
    if (preview.sets) lines.push(`Add ${plural(preview.workouts, 'workout')} (${plural(preview.sets, 'weight set')}) from ${range}.`);
    else lines.push(`Your workouts from ${range} are already up to date.`);
    if (preview.replacedSets) lines.push(`${plural(preview.replacedSets, 'set')} logged on those days will be replaced by the file's sets.`);
    if (preview.splitApplied && splitText) lines.push(`My Split will be set to: ${splitText}.`);
    const notes = [];
    if (parsed.duplicates.workouts) notes.push(`${plural(parsed.duplicates.workouts, 'duplicate workout')} left out.`);
    if (parsed.skippedTotal) notes.push(`${plural(parsed.skippedTotal, 'row')} skipped (warm-ups, cardio, or missing reps or dates).`);
    const ok = await askConfirm({
      title: 'Import workouts?',
      message: `${lines.join('\n\n')}${notes.length ? `\n\n${notes.join('\n')}` : ''}`,
      confirmLabel: 'Import',
    });
    if (!ok) return;

    let split = unset ? 'auto' : 'keep';
    if (offerSplit) {
      const replace = await askConfirm({
        title: 'Use the split from this file?',
        message: `Your history shows: ${splitText}.\n\nReplace My Split with it? Routines that aren't part of it are kept.`,
        confirmLabel: 'Replace my split',
        cancelLabel: 'Keep mine',
      });
      if (replace) split = 'replace';
    }
    onImportCsv(parsed, { split });
  };

  const doImport = async (file) => {
    if (!file) return;
    if (isCsvFile(file)) {
      doCsvImport(file);
      return;
    }
    setError('');
    let parsed;
    try {
      parsed = parseBackup(await readFileText(file));
    } catch (err) {
      setError(err instanceof BackupError ? err.message : 'Could not read that file.');
      return;
    }
    onClose();
    const from = parsed.exportedAt ? ` from ${formatShortDate(parsed.exportedAt)}` : '';
    const ok = await askConfirm({
      title: 'Restore this backup?',
      message: `Backup${from}${parsed.appVersion ? ` (Lyft ${parsed.appVersion})` : ''}: ${summaryText(parsed.summary)}.\n\nThis replaces everything currently on this device${
        isEmptySummary(summary) ? '' : ` (${summaryText(summary)})`
      }.`,
      confirmLabel: 'Restore',
      destructive: true,
    });
    if (ok) onImport(parsed);
  };

  return (
    <Modal open={open} onClose={onClose} title="Backup & Restore" size="sheet">
      <div className="backup">
        <p className="backup-intro">
          {IS_LOCAL
            ? 'Your data is stored only on this device. Save a backup now and then so you can restore it if you lose your phone, delete the app or switch devices.'
            : 'Save a copy of all your Lyft data to a file, or restore one.'}
        </p>

        <div className="backup-stats">
          <div className="metric">
            <span className="metric-label">On this device</span>
            <strong className="backup-summary">{summaryText(summary)}</strong>
          </div>
          <div className="metric">
            <span className="metric-label">Last backup</span>
            <strong className={`backup-last ${!lastAt ? 'is-never' : ''}`}>{lastBackupLabel(lastAt)}</strong>
          </div>
        </div>

        <button type="button" className="btn btn-primary backup-btn" onClick={doExport} disabled={busy}>
          {busy ? <span className="spinner" aria-hidden /> : <DownloadIcon width={18} height={18} />}
          Export backup
        </button>
        <p className="field-hint backup-hint">On iPhone, choose “Save to Files”. On Android, pick Drive, Files or email.</p>

        <div className="sheet-sub">Restore</div>
        <button type="button" className="btn btn-glass backup-btn" onClick={() => fileRef.current?.click()} disabled={busy}>
          <UploadIcon width={18} height={18} /> Import backup…
        </button>
        <p className="field-hint backup-hint">Replaces everything on this device with the backup’s data.</p>
        <input
          ref={fileRef}
          type="file"
          accept={`application/json,.json,${CSV_ACCEPT}`}
          hidden
          onChange={(e) => {
            doImport(e.target.files?.[0]);
            e.target.value = '';
          }}
        />

        <div className="sheet-sub">Import from another app</div>
        <button type="button" className="btn btn-glass backup-btn" onClick={() => csvRef.current?.click()} disabled={busy}>
          <UploadIcon width={18} height={18} /> Import Lift Off CSV…
        </button>
        <p className="field-hint backup-hint">Adds your logged weight sets and your weekly split. Importing again updates the days in the file; everything else is kept.</p>
        <input
          ref={csvRef}
          type="file"
          accept={CSV_ACCEPT}
          hidden
          onChange={(e) => {
            doCsvImport(e.target.files?.[0]);
            e.target.value = '';
          }}
        />

        {error && <p className="field-error backup-error">{error}</p>}

        {APP_VERSION && (
          <p className="backup-version tabular">
            Lyft {APP_VERSION}
            {IS_LOCAL ? ' · Local edition' : ''}
          </p>
        )}
      </div>
    </Modal>
  );
}
