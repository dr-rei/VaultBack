import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { SystemService } from './system.service';
import { NotificationDeliveryError } from './notification-errors';
import { NotificationRecord, recordNotification } from './notification-record';

export type ExecutionNotification = NotificationRecord;

/** A persisted event or outbox payload that can never be turned into an alert. It is dead-lettered at once. */
export class InvalidNotificationEvent extends Error {
  constructor(message = 'Invalid persisted notification event') { super(message); this.name = 'InvalidNotificationEvent'; }
}

const RETRY_DELAYS_MINUTES = [1, 5, 15, 60];
const MAX_ATTEMPTS = 5;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const retentionDays = (name: string, fallback: number) => {
  const value = Number.parseInt(String(process.env[name] ?? ''), 10);
  return Number.isInteger(value) && value >= 1 && value <= 3650 ? value : fallback;
};
/** How long delivered, suppressed and superseded outbox rows are kept. `NOTIFICATION_OUTBOX_RETENTION_DAYS`, default 30. */
export const notificationOutboxRetentionDays = () => retentionDays('NOTIFICATION_OUTBOX_RETENTION_DAYS', 30);
/** How long system-written execution events are kept. `EXECUTION_EVENT_RETENTION_DAYS`, default 90. */
export const executionEventRetentionDays = () => retentionDays('EXECUTION_EVENT_RETENTION_DAYS', 90);
const parseJson = (text: unknown) => { try { return JSON.parse(String(text)); } catch { throw new InvalidNotificationEvent(); } };
const isValidationError = (error: unknown) => error instanceof InvalidNotificationEvent || error instanceof SyntaxError;

/** Durable event IDs deduplicate local intent. Delivery is at least once: a crash
 * after a provider accepts a request but before the receipt commits can resend it. */
@Injectable()
export class NotificationOutboxService implements OnApplicationBootstrap {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  lastPollError: string | null = null;
  private active?: Promise<void>;
  private lastPrune = 0;
  constructor(private readonly database: DatabaseService, private readonly system: SystemService) {
    database.registerBeforeClose(() => this.stop());
  }
  onApplicationBootstrap() { this.poll(); }
  private poll() {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.poll(),1000); this.timer.unref?.();
    const now = new Date();
    if (now.getTime() - this.lastPrune >= PRUNE_INTERVAL_MS) {
      this.lastPrune = now.getTime();
      try { this.prune(now); } catch { /* retried on the next hourly pass; pruning never blocks delivery */ }
    }
    void this.deliverDue(now).then(() => { this.lastPollError = null; }).catch(() => { this.lastPollError = 'Notification delivery loop failed; durable events remain pending.'; });
  }
  async stop() { this.stopped = true; clearTimeout(this.timer); await this.active; }
  record(event: ExecutionNotification) { recordNotification(this.database, event); }
  /**
   * Turns new execution events into outbox rows. A malformed event is dead-lettered at once. Any other
   * error (for example a locked or failing database) leaves a `retrying` marker row that is processed again
   * with the delivery backoff, up to five attempts, so an infrastructure fault never drops an alert.
   */
  materialize(now = new Date()) {
    const db = this.database.db;
    db.transaction(() => {
      const cursor = Number((db.prepare('SELECT value FROM app_settings WHERE key=?').get('notification_event_cursor') as any)?.value || 0);
      const events = db.prepare('SELECT rowid as sequence,* FROM execution_events WHERE rowid>? ORDER BY rowid LIMIT 250').all(cursor) as any[];
      for (const event of events) {
        try { this.materializeEvent(event); }
        catch (error) { this.materializeFailed(event, error, 0, now); }
      }
      if (events.length) db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('notification_event_cursor',String(events[events.length - 1].sequence));
      const retries = db.prepare("SELECT id,event_id,attempts FROM notification_outbox WHERE status='retrying' AND next_attempt_at<=? ORDER BY next_attempt_at,rowid LIMIT 25").all(now.toISOString()) as any[];
      for (const retry of retries) {
        const event = db.prepare('SELECT * FROM execution_events WHERE id=?').get(String(retry.event_id).slice('materialize:'.length)) as any;
        if (!event) { db.prepare("UPDATE notification_outbox SET status='exhausted',last_error=? WHERE id=?").run('Notification event no longer exists',retry.id); continue; }
        try { this.materializeEvent(event); db.prepare('DELETE FROM notification_outbox WHERE id=?').run(retry.id); }
        catch (error) { this.materializeFailed(event, error, Number(retry.attempts) || 0, now); }
      }
    });
  }
  private materializeFailed(event: any, error: unknown, previousAttempts: number, now: Date) {
    const db = this.database.db;
    if (isValidationError(error)) {
      db.prepare('DELETE FROM notification_outbox WHERE id=?').run(`materialize:${event.id}`);
      db.prepare("INSERT OR IGNORE INTO notification_outbox(id,event_id,kind,payload_json,status,next_attempt_at,last_error,created_at) VALUES (?,?,?,'{}','exhausted',?,?,?)").run(`invalid:${event.id}`,event.id,'invalid_event',this.database.now(),'Invalid persisted notification event',this.database.now());
      return;
    }
    // Error text from the database layer is not stored: only a fixed, safe classification.
    const attempts = previousAttempts + 1;
    const next = new Date(now.getTime() + RETRY_DELAYS_MINUTES[Math.min(attempts - 1, RETRY_DELAYS_MINUTES.length - 1)] * 60000).toISOString();
    const status = attempts >= MAX_ATTEMPTS ? 'exhausted' : 'retrying';
    const message = attempts >= MAX_ATTEMPTS ? 'Notification event could not be processed after 5 attempts' : 'Notification event could not be processed; it will be retried';
    db.prepare("INSERT INTO notification_outbox(id,event_id,kind,payload_json,status,attempts,next_attempt_at,last_error,created_at) VALUES (?,?,?,'{}',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,attempts=excluded.attempts,next_attempt_at=excluded.next_attempt_at,last_error=excluded.last_error")
      .run(`materialize:${event.id}`,`materialize:${event.id}`,String(event.kind || 'event').slice(0,64),status,attempts,next,message,this.database.now());
  }
  private materializeEvent(event: any) {
    const db = this.database.db;
    if (event.execution_id) this.execution(event.execution_id);
    if (['protection_incident_resolved','protection_incident_closed'].includes(event.kind)) {
      const payload = parseJson(event.payload_json);
      db.prepare("UPDATE notification_outbox SET status='superseded' WHERE incident_id=? AND status='pending'").run(payload?.incidentId ?? null);
    }
    if (['protection_incident_opened','protection_incident_resolved'].includes(event.kind)) {
      const payload = parseJson(event.payload_json); const a = payload?.assessment;
      if (!a || typeof a !== 'object' || !payload.incidentId) throw new InvalidNotificationEvent();
      const incident = db.prepare('SELECT kind FROM protection_incidents WHERE id=?').get(payload.incidentId) as any;
      const kind = a.kind || incident?.kind;
      const resolved = event.kind === 'protection_incident_resolved';
      const message = resolved ? kind === 'freshness' ? 'Verified protection is fresh.' : kind === 'missed_start' ? 'Previously delayed work started.' : 'Long-running work ended; inspect its outcome.' : kind === 'freshness' ? 'Verified protection is stale.' : kind === 'missed_start' ? 'Scheduled work has not started.' : 'Backup work is running longer than expected.';
      const job = db.prepare('SELECT name FROM backup_jobs WHERE id=?').get(a.jobId) as any;
      const source = db.prepare('SELECT name FROM database_connections WHERE id=?').get(a.connectionId) as any;
      const destination = db.prepare('SELECT name FROM storage_targets WHERE id=?').get(a.storageTargetId) as any;
      this.record({eventId:event.id,incidentId:payload.incidentId,kind:kind === 'freshness' ? 'stale' : kind,pairs:[{connectionId:a.connectionId,storageTargetId:a.storageTargetId}],message:`${message} Schedule ${String(job?.name || a.jobId).slice(0,120)}; ${String(source?.name || a.connectionId).slice(0,120)} -> ${String(destination?.name || a.storageTargetId).slice(0,120)}.`});
    }
    if (['schedule_enqueue_error','schedule_enqueue_recovered'].includes(event.kind)) {
      const payload = parseJson(event.payload_json);
      if (!payload?.jobId) throw new InvalidNotificationEvent();
      const job = db.prepare('SELECT name FROM backup_jobs WHERE id=?').get(payload.jobId) as any;
      const name = String(job?.name || payload.jobId).slice(0,120);
      if (event.kind === 'schedule_enqueue_error') this.record({eventId:event.id,kind:'schedule_error',message:`VaultBack schedule ${name} could not queue its backup ${Number(payload.failures) || 0} times in a row and is in an error state. Check its source connections and storage targets in VaultBack.`});
      else this.record({eventId:event.id,kind:'schedule_recovered',message:`VaultBack schedule ${name} is queuing backups again.`});
    }
  }
  /**
   * Retention. sql.js writes the whole database file on every commit, so this runs at most hourly, deletes in
   * one transaction and writes nothing when there is nothing to remove. Removes delivered, suppressed and
   * superseded outbox rows older than the outbox window, and system-written execution events older than the
   * event window that the outbox has already read. Pending, retrying and dead-lettered rows, events written by
   * a user action (they carry an actor) and the audit log are never pruned. The event at the outbox cursor is
   * kept so SQLite cannot reuse a rowid at or below the cursor.
   */
  prune(now = new Date()) {
    const db = this.database.db;
    const outboxCutoff = new Date(now.getTime() - notificationOutboxRetentionDays() * DAY_MS).toISOString();
    const eventCutoff = new Date(now.getTime() - executionEventRetentionDays() * DAY_MS).toISOString();
    const cursor = Number((db.prepare('SELECT value FROM app_settings WHERE key=?').get('notification_event_cursor') as any)?.value || 0);
    const outboxWhere = "status IN ('delivered','suppressed','superseded') AND COALESCE(delivered_at,created_at)<?";
    const eventWhere = 'actor_id IS NULL AND rowid<? AND created_at<?';
    const outboxRows = Number((db.prepare(`SELECT COUNT(*) AS n FROM notification_outbox WHERE ${outboxWhere}`).get(outboxCutoff) as any).n);
    const executionEvents = Number((db.prepare(`SELECT COUNT(*) AS n FROM execution_events WHERE ${eventWhere}`).get(cursor, eventCutoff) as any).n);
    if (outboxRows || executionEvents) db.transaction(() => {
      if (outboxRows) db.prepare(`DELETE FROM notification_outbox WHERE ${outboxWhere}`).run(outboxCutoff);
      if (executionEvents) db.prepare(`DELETE FROM execution_events WHERE ${eventWhere}`).run(cursor, eventCutoff);
    });
    return { outboxRows, executionEvents };
  }
  private execution(id: string) {
    const db = this.database.db; const execution = db.prepare('SELECT * FROM backup_executions WHERE id=?').get(id) as any;
    if (!execution) return;
    const pairs = (db.prepare('SELECT p.connection_id as connectionId,p.storage_target_id as storageTargetId,p.required,p.status,p.snapshot_json as snapshotJson,c.name as sourceName,s.name as destinationName FROM backup_execution_pairs p LEFT JOIN database_connections c ON c.id=p.connection_id LEFT JOIN storage_targets s ON s.id=p.storage_target_id WHERE p.execution_id=?').all(id) as any[]).map(p => ({...p,required:Boolean(p.required)}));
    const failed = db.prepare("SELECT DISTINCT p.id FROM backup_execution_attempts a JOIN backup_execution_pairs p ON p.id=a.pair_id WHERE p.execution_id=? AND a.status='failed'").all(id);
    const terminal = ['failed','partial_failure','interrupted','success','cancelled'].includes(execution.status);
    const snapshot = pairs.length ? JSON.parse(pairs[0].snapshotJson) : {};
    const jobName = String(snapshot.name || execution.job_id).slice(0,120);
    const scope = execution.parent_execution_id ? `Schedule ${jobName}, selected-pair retry ${id} from parent ${execution.parent_execution_id}` : `Schedule ${jobName}, execution ${id}`;
    const labels = pairs.map(p => {
      const config = JSON.parse(p.snapshotJson);
      const databases = config.database_scope === 'all' ? 'all databases' : String(JSON.parse(config.database_names || '[]').join(', ')).slice(0,120);
      return `${String(p.sourceName || p.connectionId).slice(0,80)} [${databases}] -> ${String(p.destinationName || p.storageTargetId).slice(0,80)} (${p.required ? 'required' : 'optional'}: ${p.status})`;
    });
    const shown: string[] = []; let size = 0;
    for (const label of labels) { if (size + label.length > 1200) break; shown.push(label); size += label.length + 2; }
    const summary = shown.join('; ') + (shown.length < labels.length ? `; ${labels.length - shown.length} more pairs; inspect execution details.` : '');
    const add = (kind: ExecutionNotification['kind'], message: string) => this.record({eventId:`execution:${id}:${kind}`,executionId:id,kind,pairs:pairs.map(({connectionId,storageTargetId,required,status}) => ({connectionId,storageTargetId,required,status})),message:`${scope}: ${message} ${summary}`});
    if (!terminal && failed.length) add('first_failure','Backup attempt failed; automatic retries may still be pending.');
    if (terminal) db.prepare("UPDATE notification_outbox SET status='superseded' WHERE event_id=? AND status='pending'").run(`execution:${id}:first_failure`);
    if (terminal && execution.status !== 'cancelled') {
      if (execution.status === 'success') add(failed.length || execution.parent_execution_id ? 'recovered' : 'success',execution.parent_execution_id ? 'Selected pairs completed successfully; inspect the parent for other outcomes.' : failed.length ? 'Automatic retry recovered all execution pairs.' : 'Backup completed successfully.');
      else add('final_failure','Backup finished with unsuccessful pairs; inspect required and optional outcomes.');
    }
    // Keep one grouped first-failure payload current as additional pairs fail.
    if (failed.length) db.prepare("UPDATE notification_outbox SET payload_json=? WHERE event_id=? AND status='pending'").run(JSON.stringify({eventId:`execution:${id}:first_failure`,executionId:id,kind:'first_failure',pairs:pairs.map(({connectionId,storageTargetId,required,status}) => ({connectionId,storageTargetId,required,status})),message:`${scope}: Backup attempt failed. ${summary}`,preference:'backup_failed'}),`execution:${id}:first_failure`);
  }
  deliverDue(now: Date): Promise<void> {
    if (this.stopped) return Promise.resolve();
    // Materialization keeps its one-second cadence even while a slow provider
    // is serving the sole delivery worker.
    try { this.materialize(now); } catch (error) { return Promise.reject(error); }
    if (this.active) return this.active;
    this.active = this.flush(now).finally(() => { this.active = undefined; });
    return this.active;
  }
  private async flush(now: Date): Promise<void> {
    const db = this.database.db;
    const started = Date.now();
    const completionTime = () => new Date(now.getTime() + Math.max(0,Date.now() - started));
    const rows = db.prepare("SELECT * FROM notification_outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at,rowid LIMIT 25").all(now.toISOString()) as any[];
    for (const row of rows) {
      if (this.stopped) break;
      const current = db.prepare('SELECT status,payload_json FROM notification_outbox WHERE id=?').get(row.id) as any;
      if (current?.status !== 'pending') continue;
      let payload: any;
      try { payload = JSON.parse(current.payload_json); if (!payload || typeof payload.message !== 'string') throw new InvalidNotificationEvent(); }
      catch {
        // A payload that cannot be read can never be delivered: dead-letter it and keep serving later rows.
        db.prepare("UPDATE notification_outbox SET status='exhausted',last_error='Invalid notification payload' WHERE id=? AND status='pending'").run(row.id); continue;
      }
      if (!this.system.notificationEnabled(payload.preference)) {
        db.prepare("UPDATE notification_outbox SET status='suppressed' WHERE id=?").run(row.id); continue;
      }
      try {
        await this.system.sendNotification(payload.preference,payload.message);
        db.prepare("UPDATE notification_outbox SET status='delivered',attempts=attempts+1,delivered_at=?,last_error=NULL WHERE id=?").run(completionTime().toISOString(),row.id);
      } catch (error: any) {
        const attempts = row.attempts + 1;
        // Provider response bodies and request URLs can contain credentials. Store
        // only adapter-owned classifications, never arbitrary provider exceptions.
        const message = error instanceof NotificationDeliveryError || /^Notification provider returned HTTP \d{3}$/.test(error?.message) ? String(error.message).slice(0, 200) : error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'Notification delivery timed out' : 'Notification delivery failed';
        const delay = RETRY_DELAYS_MINUTES[Math.min(attempts - 1,RETRY_DELAYS_MINUTES.length - 1)] * 60000;
        db.prepare("UPDATE notification_outbox SET status=?,attempts=?,next_attempt_at=?,last_error=? WHERE id=? AND status='pending'").run(attempts >= MAX_ATTEMPTS ? 'exhausted' : 'pending',attempts,new Date(completionTime().getTime() + delay).toISOString(),message,row.id);
      }
    }
  }
  list() { return this.database.db.prepare('SELECT id,execution_id as executionId,incident_id as incidentId,kind,status,attempts,next_attempt_at as nextAttemptAt,delivered_at as deliveredAt,last_error as lastError,created_at as createdAt FROM notification_outbox ORDER BY created_at DESC LIMIT 100').all(); }
}
