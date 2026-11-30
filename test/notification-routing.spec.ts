import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';
import { NotificationOutboxService } from '../src/system/notification-outbox.service';
import { notificationDns } from '../src/system/notification-url-guard';
import { NotificationDeliveryError } from '../src/system/notification-errors';
import { BackupService } from '../src/backup/backup.service';
import { RecoveryService } from '../src/recovery/recovery.service';
import { ExecutionService } from '../src/backup/execution.service';
import { ExecutionStore } from '../src/backup/execution.store';

describe('alerts routed through the Notification outbox', () => {
  let database: DatabaseService; let system: SystemService; let outbox: NotificationOutboxService; let send: jest.SpyInstance;
  let directory: string; let previous: string | undefined;
  const rows = () => database.db.prepare('SELECT * FROM notification_outbox ORDER BY created_at,rowid').all() as any[];
  const later = (minutes = 0) => new Date(Date.now() + 1000 + minutes * 60000);

  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-routing-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit();
    system = new SystemService(database, { publish: jest.fn() } as any); outbox = new NotificationOutboxService(database, system);
    jest.spyOn(notificationDns, 'lookup').mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
    await system.saveNotificationSettings({ enabled: true, provider: 'generic', webhookUrl: 'https://example.invalid/notify' });
    send = jest.spyOn(system, 'sendNotification').mockResolvedValue();
    const db = database.db; const now = database.now();
    db.prepare('INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('admin', 'admin', 'dummy', 'admin', now);
    db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('source', 'Source', 'mysql', '127.0.0.1', 3306, 'u', database.encrypt(''), 'sample', now);
    db.prepare("INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,connection_purpose,created_at) VALUES (?,?,?,?,?,?,?,?,'recovery',?)").run('recovery', 'Recovery', 'mysql', '127.0.0.2', 3306, 'u', database.encrypt(''), '', now);
    db.prepare('INSERT INTO storage_targets (id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('storage', 'Local', 'local', database.encrypt({ path: directory }), now);
    db.prepare('INSERT INTO backup_jobs (id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,database_scope,database_names,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('job', 'Nightly', 'source', 'storage', '0 2 * * *', 'nightly', 'selected', '["sample"]', now);
    db.prepare('INSERT INTO backup_runs (id,job_id,status,started_at,finished_at,filename,sha256,storage_target_id,database_connection_id) VALUES (?,?,?,?,?,?,?,?,?)').run('run', 'job', 'success', now, now, 'nightly.sql', 'a'.repeat(64), 'storage', 'source');
  });
  afterEach(async () => {
    jest.restoreAllMocks(); await outbox.stop(); await database.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('outbox failure classes', () => {
    it('retries an event that failed for an infrastructure reason instead of dead-lettering it', async () => {
      database.db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('incident', 'protection_incident_opened', JSON.stringify({ incidentId: 'i1', assessment: { kind: 'freshness', jobId: 'job', connectionId: 'source', storageTargetId: 'storage' } }), database.now());
      const record = jest.spyOn(outbox, 'record').mockImplementationOnce(() => { throw new Error('SQLITE_IOERR: disk I/O error'); });
      await outbox.deliverDue(later());
      expect(rows().find(row => row.kind === 'invalid_event')).toBeUndefined();
      expect(rows().find(row => row.id === 'materialize:incident')).toMatchObject({ status: 'retrying', attempts: 1, last_error: 'Notification event could not be processed; it will be retried' });
      expect(send).not.toHaveBeenCalled();
      record.mockRestore();
      await outbox.deliverDue(later(2));
      expect(send).toHaveBeenCalledTimes(1); expect(send.mock.calls[0][0]).toBe('backup_stale');
      expect(rows().find(row => row.id === 'materialize:incident')).toBeUndefined();
    });

    it('stops retrying an event after a bounded number of attempts', async () => {
      database.db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('incident', 'protection_incident_opened', JSON.stringify({ incidentId: 'i1', assessment: { kind: 'freshness', jobId: 'job', connectionId: 'source', storageTargetId: 'storage' } }), database.now());
      jest.spyOn(outbox, 'record').mockImplementation(() => { throw new Error('database is locked'); });
      let minutes = 0;
      for (const delay of [0, 1, 5, 15, 60, 60, 60]) { minutes += delay + 1; await outbox.deliverDue(later(minutes)); }
      expect(rows().find(row => row.id === 'materialize:incident')).toMatchObject({ status: 'exhausted', attempts: 5 });
    });

    it('dead-letters a malformed event immediately and an incident event without an assessment', async () => {
      database.db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('broken', 'protection_incident_opened', '{broken', database.now());
      database.db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('empty', 'protection_incident_opened', JSON.stringify({ incidentId: 'x' }), database.now());
      await outbox.deliverDue(later());
      expect(rows().filter(row => row.kind === 'invalid_event').map(row => row.status)).toEqual(['exhausted', 'exhausted']);
      expect(rows().find(row => row.status === 'retrying')).toBeUndefined();
    });

    it('dead-letters an outbox row whose payload cannot be read without blocking later rows', async () => {
      database.db.prepare("INSERT INTO notification_outbox(id,event_id,kind,payload_json,next_attempt_at,created_at) VALUES ('bad','bad','first_failure','{oops',?,?)").run(database.now(), '2026-01-01T00:00:00.000Z');
      outbox.record({ eventId: 'good', kind: 'first_failure', pairs: [], message: 'failure' });
      await outbox.deliverDue(later());
      expect(rows().find(row => row.id === 'bad')).toMatchObject({ status: 'exhausted', last_error: 'Invalid notification payload' });
      expect(rows().find(row => row.id === 'good')).toMatchObject({ status: 'delivered' });
    });
  });

  describe('cooldown alerts', () => {
    it('records storage alerts in the outbox and starts the cooldown only after a successful send', async () => {
      send.mockRejectedValueOnce(new NotificationDeliveryError('http_500', 'Notification provider returned HTTP 500'));
      expect(system.notifyOnce('storage_failed', 'storage', 'down')).toBe(true);
      expect(system.notifyOnce('storage_failed', 'storage', 'down')).toBe(false);
      expect(rows()).toHaveLength(1);
      await outbox.deliverDue(later());
      expect(rows()[0]).toMatchObject({ status: 'pending', attempts: 1, kind: 'storage_failed' });
      expect(system.notifyOnce('storage_failed', 'storage', 'down')).toBe(false);
      await outbox.deliverDue(later(2));
      expect(rows()[0]).toMatchObject({ status: 'delivered' });
      expect(system.notifyOnce('storage_failed', 'storage', 'down')).toBe(false);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('records nothing and starts no cooldown while the event is switched off', async () => {
      await system.saveNotificationSettings({ enabled: false });
      expect(system.notifyOnce('capacity_warning', 'Application data', 'full')).toBe(false);
      expect(rows()).toHaveLength(0);
      await system.saveNotificationSettings({ enabled: true });
      expect(system.notifyOnce('capacity_warning', 'Application data', 'full')).toBe(true);
    });
  });

  describe('restore and rehearsal events', () => {
    it('adds restore and rehearsal preferences with failures on and success off', async () => {
      expect(system.getNotificationSettings().events).toMatchObject({ restore_success: false, restore_failed: true, rehearsal_failed: true, pitr_gap: true });
      await system.saveNotificationSettings({ enabled: true, events: { restore_success: true, pitr_gap: false } });
      await system.saveNotificationSettings({ enabled: true, events: { backup_stale: false } });
      expect(system.getNotificationSettings().events).toMatchObject({ restore_success: true, restore_failed: true, rehearsal_failed: true, pitr_gap: false });
    });

    it('emits restore_failed for a started operator restore and restore_success for a completed one', async () => {
      const backups = new BackupService(database, {} as any, system, { publish: jest.fn() } as any);
      const perform = jest.spyOn(backups as any, 'performRestore');
      perform.mockImplementationOnce(async (_run: any, _input: any, attempt: any) => { attempt.started = true; attempt.destinationName = 'Recovery'; throw Object.assign(new Error('mysql exited with https://secret.invalid/x'), { code: 'ER_ACCESS_DENIED_ERROR' }); });
      await expect(backups.restoreRun('run', { mode: 'new' }, { userId: 'admin' })).rejects.toThrow();
      perform.mockImplementationOnce(async (_run: any, _input: any, attempt: any) => { attempt.started = true; attempt.destinationName = 'Recovery'; return { ok: true, destination: 'Recovery' }; });
      await backups.restoreRun('run', { mode: 'new' }, { userId: 'admin' });
      await system.saveNotificationSettings({ enabled: true, events: { restore_success: true } });
      await outbox.deliverDue(later());
      expect(send.mock.calls.map(call => call[0])).toEqual(['restore_failed', 'restore_success']);
      expect(send.mock.calls[0][1]).toContain('Nightly'); expect(send.mock.calls[0][1]).toContain('ER_ACCESS_DENIED_ERROR');
      expect(send.mock.calls[0][1]).not.toContain('secret.invalid');
      expect(send.mock.calls.some(call => call[0] === 'backup_success')).toBe(false);
    });

    it('does not alert for a restore rejected before it started', async () => {
      const backups = new BackupService(database, {} as any, system, { publish: jest.fn() } as any);
      jest.spyOn(backups as any, 'performRestore').mockRejectedValueOnce(new Error('Type the database name to confirm'));
      await expect(backups.restoreRun('run', { mode: 'overwrite' }, { userId: 'admin' })).rejects.toThrow();
      expect(rows()).toHaveLength(0);
    });

    it('emits rehearsal_failed when a PITR rehearsal fails', () => {
      const backups = new BackupService(database, {} as any, system, { publish: jest.fn() } as any);
      database.db.prepare('INSERT INTO pitr_rehearsals (id,connection_id,backup_run_id,recovery_connection_id,target_time,status,progress,stage,started_at,evidence_json) VALUES (?,?,?,?,?,?,?,?,?,?)').run('pr', 'source', 'run', 'recovery', database.now(), 'running', 1, 'queued', database.now(), '{}');
      (backups as any).setPitrRehearsal('pr', { status: 'failed', progress: 100, stage: 'finished', errorMessage: 'boom', finished: true });
      (backups as any).setPitrRehearsal('pr', { status: 'failed', progress: 100, stage: 'finished', errorMessage: 'boom', finished: true });
      expect(rows().map(row => row.kind)).toEqual(['rehearsal_failed']);
    });

    it('emits pitr_gap once when coverage changes into a gap', () => {
      const backups = new BackupService(database, {} as any, system, { publish: jest.fn() } as any);
      database.db.prepare("INSERT INTO pitr_sources (connection_id,storage_target_id,enabled,gap_status) VALUES ('source','storage',1,'continuous')").run();
      (backups as any).recordPitrCaptureState('source', 'storage', null, 'gap', 'Baseline log purged', null);
      (backups as any).recordPitrCaptureState('source', 'storage', null, 'gap', 'Baseline log purged', null);
      expect(rows().map(row => row.kind)).toEqual(['pitr_gap']);
      expect(JSON.parse(rows()[0].payload_json).message).toContain('Source');
    });

    it('emits rehearsal_failed when an artifact rehearsal fails', async () => {
      const backups = { restoreArtifactForRehearsal: jest.fn().mockRejectedValue(new Error('restore broke')) };
      const recovery = new RecoveryService(database, backups as any, {} as any, {} as any);
      recovery.rehearseArtifact({ backupRunId: 'run', recoveryConnectionId: 'recovery' }, { userId: 'admin' });
      await Promise.all([...(recovery as any).artifactWorkers]);
      expect(rows().map(row => row.kind)).toEqual(['rehearsal_failed']);
    });

    it('emits rehearsal_failed without the error text when a scheduled recovery test fails', async () => {
      database.db.prepare('INSERT INTO recovery_plans (id,name,job_id,destination_connection_id,created_at) VALUES (?,?,?,?,?)').run('plan', 'Weekly test', 'job', 'recovery', database.now());
      const backups = { restoreRunForRecoveryTest: jest.fn().mockRejectedValue(new Error('access denied for https://secret.invalid/x')) };
      const storage = { get: jest.fn().mockReturnValue({}), isAvailable: jest.fn().mockResolvedValue(true), immutabilityStatus: jest.fn().mockReturnValue({}) };
      const recovery = new RecoveryService(database, backups as any, storage as any, { publishThrottled: jest.fn() } as any);
      await expect(recovery.runTest('plan')).rejects.toThrow('Recovery test failed');
      expect(rows().map(row => row.kind)).toEqual(['rehearsal_failed']);
      const message = JSON.parse(rows()[0].payload_json).message;
      expect(message).toContain('Weekly test'); expect(message).toContain('Recovery'); expect(message).not.toContain('secret.invalid');
    });
  });

  describe('repeated enqueue failures', () => {
    it('enters an error state after three failures, writes one event and one notification, then recovers', async () => {
      const queue = new ExecutionService(new ExecutionStore(database));
      database.db.prepare("UPDATE backup_jobs SET next_run_at='2026-01-01T00:00:00.000Z'").run();
      const enqueue = jest.spyOn(queue, 'enqueue').mockImplementation(() => { throw new Error('Source connection missing'); });
      for (let index = 0; index < 6; index++) queue.runDue();
      const kinds = (database.db.prepare('SELECT kind FROM execution_events ORDER BY rowid').all() as any[]).map(row => row.kind);
      expect(kinds.filter(kind => kind === 'schedule_enqueue_failed')).toHaveLength(2);
      expect(kinds.filter(kind => kind === 'schedule_enqueue_error')).toHaveLength(1);
      expect(database.db.prepare('SELECT enqueue_failure_count,enqueue_error_at FROM backup_jobs WHERE id=?').get('job')).toMatchObject({ enqueue_failure_count: 6, enqueue_error_at: expect.any(String) });
      await outbox.deliverDue(later());
      expect(send).toHaveBeenCalledTimes(1); expect(send.mock.calls[0][0]).toBe('backup_failed');
      expect(send.mock.calls[0][1]).toContain('Nightly');
      enqueue.mockRestore(); jest.spyOn(queue, 'enqueue').mockReturnValue({ id: 'e1' } as any);
      queue.runDue();
      expect(database.db.prepare('SELECT enqueue_failure_count,enqueue_error_at FROM backup_jobs WHERE id=?').get('job')).toEqual({ enqueue_failure_count: 0, enqueue_error_at: null });
      await outbox.deliverDue(later(1));
      expect(send.mock.calls.map(call => call[0])).toEqual(['backup_failed', 'backup_recovered']);
    });
  });

  describe('retention', () => {
    it('prunes old delivered outbox rows and materialized execution events but keeps audit, pending, dead-lettered and actor rows', async () => {
      const db = database.db; const old = '2026-01-01T00:00:00.000Z'; const now = new Date('2026-06-01T00:00:00.000Z');
      for (const [id, status] of [['delivered', 'delivered'], ['suppressed', 'suppressed'], ['superseded', 'superseded'], ['pending', 'pending'], ['exhausted', 'exhausted']]) db.prepare('INSERT INTO notification_outbox(id,event_id,kind,payload_json,status,next_attempt_at,delivered_at,created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, id, 'success', '{}', status, '2999-01-01T00:00:00.000Z', status === 'delivered' ? old : null, old);
      db.prepare('INSERT INTO notification_outbox(id,event_id,kind,payload_json,status,next_attempt_at,delivered_at,created_at) VALUES (?,?,?,?,?,?,?,?)').run('recent', 'recent', 'success', '{}', 'delivered', old, '2026-05-25T00:00:00.000Z', '2026-05-25T00:00:00.000Z');
      db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('old-system', 'enqueued', '{}', old);
      db.prepare('INSERT INTO execution_events(id,kind,actor_id,payload_json,created_at) VALUES (?,?,?,?,?)').run('old-actor', 'priority_changed', 'admin', '{}', old);
      db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('old-unread', 'enqueued', '{}', old);
      db.prepare('INSERT INTO execution_events(id,kind,payload_json,created_at) VALUES (?,?,?,?)').run('old-last', 'enqueued', '{}', old);
      const cursor = (db.prepare("SELECT rowid FROM execution_events WHERE id='old-actor'").get() as any).rowid;
      db.prepare("INSERT INTO app_settings(key,value) VALUES ('notification_event_cursor',?)").run(String(cursor));
      system.audit('admin', 'test.action');
      const audits = (db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get() as any).n;
      const result = outbox.prune(now);
      expect(result).toEqual({ outboxRows: 3, executionEvents: 1 });
      expect((db.prepare('SELECT id FROM notification_outbox ORDER BY id').all() as any[]).map(row => row.id)).toEqual(['exhausted', 'pending', 'recent']);
      expect((db.prepare('SELECT id FROM execution_events ORDER BY rowid').all() as any[]).map(row => row.id)).toEqual(['old-actor', 'old-unread', 'old-last']);
      expect((db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get() as any).n).toBe(audits);
    });

    it('reads the retention windows from the environment', () => {
      const saved = { outbox: process.env.NOTIFICATION_OUTBOX_RETENTION_DAYS, events: process.env.EXECUTION_EVENT_RETENTION_DAYS };
      try {
        process.env.NOTIFICATION_OUTBOX_RETENTION_DAYS = '1'; process.env.EXECUTION_EVENT_RETENTION_DAYS = '2';
        const db = database.db; const now = new Date('2026-06-10T00:00:00.000Z');
        db.prepare('INSERT INTO notification_outbox(id,event_id,kind,payload_json,status,next_attempt_at,delivered_at,created_at) VALUES (?,?,?,?,?,?,?,?)').run('two-days', 'two-days', 'success', '{}', 'delivered', now.toISOString(), '2026-06-08T00:00:00.000Z', '2026-06-08T00:00:00.000Z');
        expect(outbox.prune(now).outboxRows).toBe(1);
      } finally {
        if (saved.outbox === undefined) delete process.env.NOTIFICATION_OUTBOX_RETENTION_DAYS; else process.env.NOTIFICATION_OUTBOX_RETENTION_DAYS = saved.outbox;
        if (saved.events === undefined) delete process.env.EXECUTION_EVENT_RETENTION_DAYS; else process.env.EXECUTION_EVENT_RETENTION_DAYS = saved.events;
      }
    });
  });
});
