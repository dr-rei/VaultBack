import { DatabaseService } from '../database/database.service';
import { StorageService } from '../storage/storage.service';
import { StorageTarget } from '../types';

export interface RetentionInput {
  jobId: string;
  runId: string;
  target: StorageTarget;
  storageFolder: string;
  retentionCount: number;
  signal?: AbortSignal;
}

export interface RetentionOutcome {
  removed: string[];
  candidates: number;
  skipped: string | null;
  warnings: string[];
  message: string;
}

interface RetentionRun { id: string; filename: string; storageLocation: string | null; storageFolder: string | null }

/**
 * Next value of the artifact sequence. Retention ranks runs by this database
 * sequence instead of filenames or clock time, so a clock change on the host
 * cannot make a new artifact look older than the ones it replaces.
 */
export function nextArtifactSequence(store: DatabaseService): number {
  const row = store.db.prepare('SELECT COALESCE(MAX(artifact_sequence),0) as value FROM backup_runs').get() as any;
  return Number(row?.value || 0) + 1;
}

/**
 * Successful runs of the schedule on this target and folder that fall outside
 * the retention count. The run just recorded is always kept and is never a
 * candidate. Runs are tracked by their recorded filename, so a changed filename
 * prefix does not hide older runs, and files VaultBack did not record are never
 * touched.
 */
export function retentionCandidates(store: DatabaseService, input: Omit<RetentionInput, 'signal' | 'target'> & { storageTargetId: string }): RetentionRun[] {
  const keep = Math.max(1, Math.floor(Number(input.retentionCount) || 1));
  const rows = store.db.prepare(`SELECT id,filename,storage_location as storageLocation,storage_folder as storageFolder FROM backup_runs
    WHERE job_id=? AND id<>? AND status='success' AND filename IS NOT NULL AND filename<>''
      AND COALESCE(storage_target_id,(SELECT storage_target_id FROM backup_jobs WHERE id=?))=? AND COALESCE(storage_folder,'')=?
    ORDER BY (artifact_sequence IS NULL) ASC, artifact_sequence DESC, finished_at DESC, started_at DESC, filename DESC`).all(input.jobId, input.runId, input.jobId, input.storageTargetId, input.storageFolder) as any[];
  const current = store.db.prepare('SELECT filename FROM backup_runs WHERE id=?').get(input.runId) as any;
  // The current run occupies one of the kept slots.
  return rows.slice(Math.max(0, keep - 1)).filter(row => row.filename !== current?.filename);
}

function expireRun(store: DatabaseService, runId: string) {
  store.db.prepare("UPDATE backup_runs SET status='expired',verification_status='expired',verification_message='Backup removed by retention rotation' WHERE id=? AND status='success'").run(runId);
}

/**
 * Applies the schedule's retention count to its recorded runs. Each confirmed
 * deletion expires its run immediately, so a later failure or cancellation
 * cannot lose track of what was already removed.
 */
export async function applyRetention(store: DatabaseService, storage: StorageService, input: RetentionInput): Promise<RetentionOutcome> {
  const keep = Math.max(1, Math.floor(Number(input.retentionCount) || 1));
  const candidates = retentionCandidates(store, { ...input, storageTargetId: input.target.id });
  const removed: string[] = []; const warnings: string[] = [];
  const blocked = storage.retentionBlockedReason(input.target);
  if (blocked) {
    if (!candidates.length) return { removed, candidates: 0, skipped: blocked, warnings, message: `Retention skipped: ${blocked} No backups exceed the retention count of ${keep}.` };
    const warning = `Retention skipped: ${blocked} ${candidates.length} older backup${candidates.length === 1 ? '' : 's'} beyond the retention count of ${keep} remain${candidates.length === 1 ? 's' : ''} in storage.`;
    return { removed, candidates: candidates.length, skipped: blocked, warnings: [warning], message: warning };
  }
  for (const run of candidates) {
    try {
      input.signal?.throwIfAborted();
      await storage.removeArtifact(input.target, run.filename, run.storageFolder || '', run.storageLocation || undefined, input.signal);
      expireRun(store, run.id); removed.push(run.filename);
    } catch (error: any) {
      warnings.push(`Retention incomplete; any unacknowledged deletion requires destination inspection: ${String(error?.message || error).slice(0, 500)}`);
      break;
    }
  }
  const message = warnings.length
    ? `${warnings[0]}${removed.length ? ` (removed ${removed.length} older backup${removed.length === 1 ? '' : 's'} before stopping)` : ''}`
    : removed.length
      ? `Removed ${removed.length} older backup${removed.length === 1 ? '' : 's'}; kept the ${keep} most recent`
      : `No older backups needed removal; ${keep === 1 ? 'the retention count keeps 1 backup' : `the retention count keeps ${keep} backups`}`;
  return { removed, candidates: candidates.length, skipped: null, warnings, message };
}
