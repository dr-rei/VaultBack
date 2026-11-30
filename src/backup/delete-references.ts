import { BadRequestException, ConflictException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

export type ReferenceKind = 'schedule' | 'connection' | 'storage';

/**
 * What still points at a schedule, connection or storage target.
 * `blocking` references must be removed or changed first; a delete is always refused while any remain.
 * `history` references (runs, artifacts, archived schedules) can be kept by archiving instead of deleting.
 */
export interface DeleteReferences {
  kind: ReferenceKind;
  id: string;
  name: string;
  archived: boolean;
  blocking: Record<string, number>;
  history: Record<string, number>;
}

export interface DeleteRequest { mode?: string; confirmName?: string }

const ACTIVE_EXECUTION = "('queued','running','cancel_requested','retrying')";
const ACTIVE_PAIR = "('queued','running','retry_wait')";
const LABELS: Record<string, [string, string]> = {
  schedules: ['schedule', 'schedules'], archivedSchedules: ['archived schedule', 'archived schedules'], runs: ['backup run', 'backup runs'],
  activeExecutions: ['queued or running execution', 'queued or running executions'], activePairs: ['queued or running pair', 'queued or running pairs'],
  recoveryPlans: ['recovery plan', 'recovery plans'], pitrSources: ['enabled PITR source', 'enabled PITR sources'], pitrBaselines: ['PITR baseline setting', 'PITR baseline settings'],
  pitrArtifacts: ['PITR binlog artifact', 'PITR binlog artifacts'], executions: ['finished execution', 'finished executions']
};
const NOUN: Record<ReferenceKind, string> = { schedule: 'Schedule', connection: 'Database connection', storage: 'Storage target' };

const count = (store: DatabaseService, sql: string, ...params: unknown[]) => Number((store.db.prepare(sql).get(...params) as any)?.count || 0);
const nonZero = (values: Record<string, number>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value > 0));
const total = (values: Record<string, number>) => Object.values(values).reduce((sum, value) => sum + value, 0);

export function describeReferences(values: Record<string, number>) {
  return Object.entries(values).filter(([, value]) => value > 0).map(([key, value]) => `${value} ${(LABELS[key] || [key, key])[value === 1 ? 0 : 1]}`).join(', ');
}

export function scheduleReferences(store: DatabaseService, id: string): DeleteReferences {
  const row = store.db.prepare('SELECT id,name,archived_at FROM backup_jobs WHERE id=?').get(id) as any;
  if (!row) throw new BadRequestException('Backup schedule not found');
  return {
    kind: 'schedule', id, name: String(row.name), archived: Boolean(row.archived_at),
    blocking: nonZero({
      activeExecutions: count(store, `SELECT COUNT(*) as count FROM backup_executions WHERE job_id=? AND status IN ${ACTIVE_EXECUTION}`, id),
      recoveryPlans: count(store, 'SELECT COUNT(*) as count FROM recovery_plans WHERE job_id=?', id),
      pitrBaselines: count(store, 'SELECT COUNT(*) as count FROM pitr_sources WHERE base_job_id=? AND enabled=1', id)
    }),
    history: nonZero({
      runs: count(store, 'SELECT COUNT(*) as count FROM backup_runs WHERE job_id=?', id),
      executions: count(store, `SELECT COUNT(*) as count FROM backup_executions WHERE job_id=? AND status NOT IN ${ACTIVE_EXECUTION}`, id)
    })
  };
}

const jobsUsing = (column: 'connection_id' | 'storage_target_id', legacy: 'database_connection_id' | 'storage_target_id', link: string, archived: boolean) =>
  `SELECT COUNT(*) as count FROM backup_jobs j WHERE j.archived_at IS ${archived ? 'NOT ' : ''}NULL AND (j.${legacy}=? OR EXISTS (SELECT 1 FROM ${link} l WHERE l.job_id=j.id AND l.${column}=?))`;

export function connectionReferences(store: DatabaseService, id: string): DeleteReferences {
  const row = store.db.prepare("SELECT id,name,archived_at FROM database_connections WHERE id=? AND COALESCE(connection_purpose,'backup') <> 'recovery'").get(id) as any;
  if (!row) throw new BadRequestException('Database connection not found');
  return {
    kind: 'connection', id, name: String(row.name), archived: Boolean(row.archived_at),
    blocking: nonZero({
      schedules: count(store, jobsUsing('connection_id', 'database_connection_id', 'backup_job_connections', false), id, id),
      activePairs: count(store, `SELECT COUNT(*) as count FROM backup_execution_pairs WHERE connection_id=? AND status IN ${ACTIVE_PAIR}`, id),
      recoveryPlans: count(store, 'SELECT COUNT(*) as count FROM recovery_plans WHERE destination_connection_id=?', id),
      pitrSources: count(store, 'SELECT COUNT(*) as count FROM pitr_sources WHERE connection_id=? AND enabled=1', id)
    }),
    history: nonZero({
      runs: count(store, 'SELECT COUNT(*) as count FROM backup_runs WHERE database_connection_id=?', id),
      archivedSchedules: count(store, jobsUsing('connection_id', 'database_connection_id', 'backup_job_connections', true), id, id),
      pitrArtifacts: count(store, 'SELECT COUNT(*) as count FROM pitr_artifacts WHERE connection_id=?', id)
    })
  };
}

export function storageReferences(store: DatabaseService, id: string): DeleteReferences {
  const row = store.db.prepare('SELECT id,name,archived_at FROM storage_targets WHERE id=?').get(id) as any;
  if (!row) throw new BadRequestException('Storage target not found');
  return {
    kind: 'storage', id, name: String(row.name), archived: Boolean(row.archived_at),
    blocking: nonZero({
      schedules: count(store, jobsUsing('storage_target_id', 'storage_target_id', 'backup_job_storages', false), id, id),
      activePairs: count(store, `SELECT COUNT(*) as count FROM backup_execution_pairs WHERE storage_target_id=? AND status IN ${ACTIVE_PAIR}`, id),
      pitrSources: count(store, 'SELECT COUNT(*) as count FROM pitr_sources WHERE storage_target_id=? AND enabled=1', id)
    }),
    history: nonZero({
      // Legacy runs without a recorded target fall back to their schedule's target, as downloads do.
      runs: count(store, 'SELECT COUNT(*) as count FROM backup_runs r LEFT JOIN backup_jobs j ON j.id=r.job_id WHERE COALESCE(r.storage_target_id,j.storage_target_id)=?', id),
      archivedSchedules: count(store, jobsUsing('storage_target_id', 'storage_target_id', 'backup_job_storages', true), id, id),
      pitrArtifacts: count(store, 'SELECT COUNT(*) as count FROM pitr_artifacts WHERE storage_target_id=?', id)
    })
  };
}

/**
 * Decides how a delete proceeds:
 * - blocking references: always refused with 409;
 * - history references: refused with 409 unless the request asks to archive and repeats the exact name;
 * - no references: the caller deletes the row.
 * Returns 'archive' or 'delete'. History is never cascade-deleted.
 */
export function resolveDelete(references: DeleteReferences, request: DeleteRequest = {}): 'archive' | 'delete' | 'already-archived' {
  const noun = NOUN[references.kind];
  if (total(references.blocking)) {
    throw new ConflictException({ statusCode: 409, error: 'Conflict', message: `${noun} "${references.name}" is still used by ${describeReferences(references.blocking)}. Remove or change those first.`, references });
  }
  if (references.archived) return 'already-archived';
  if (!total(references.history)) return 'delete';
  const keep = `${noun} "${references.name}" has ${describeReferences(references.history)}.`;
  if (request.mode !== 'archive') throw new ConflictException({ statusCode: 409, error: 'Conflict', message: `${keep} Choose archive to keep the run history reachable; it cannot be deleted while history references it.`, references });
  if (String(request.confirmName ?? '').trim() !== references.name.trim()) throw new ConflictException({ statusCode: 409, error: 'Conflict', message: `${keep} Type the name exactly to archive it.`, references });
  return 'archive';
}
