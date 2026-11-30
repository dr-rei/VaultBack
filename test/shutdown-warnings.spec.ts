import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/database/database.service';
import { ExecutionService } from '../src/backup/execution.service';
import { ExecutionStore } from '../src/backup/execution.store';
import { BackupService } from '../src/backup/backup.service';

describe('stage-specific warnings at shutdown', () => {
  let database: DatabaseService; let store: ExecutionStore; let service: ExecutionService; let directory: string; let previous: string | undefined;
  const realtime = { publish: jest.fn(), publishThrottled: jest.fn() } as any;

  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-shutdown-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit(); store = new ExecutionStore(database); service = new ExecutionService(store);
    const db = database.db; const now = database.now();
    db.prepare('INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('admin', 'admin', 'dummy', 'admin', now);
    db.prepare('INSERT INTO database_connections(id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c1', 'source', 'mysql', 'localhost', 3306, 'u', database.encrypt('secret'), 'db', now);
    db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s1', 'target', 'local', database.encrypt({ path: directory }), now);
    db.prepare('INSERT INTO backup_jobs(id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,created_at) VALUES (?,?,?,?,?,?,?)').run('j', 'job', 'c1', 's1', '0 0 * * *', 'backup', now);
    db.prepare('INSERT INTO backup_job_connections(job_id,connection_id,database_names,position) VALUES (?,?,?,?)').run('j', 'c1', '["db"]', 0);
    db.prepare('INSERT INTO backup_job_storages(job_id,storage_target_id,position) VALUES (?,?,?)').run('j', 's1', 0);
  });
  afterEach(() => { database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  it('keeps the original error next to the upload-stage warning when shutdown interrupts an upload', async () => {
    const e = service.enqueue('j', 'manual', { userId: 'admin' }); const context = store.startAttempt(e.pairs[0].id); const controller = new AbortController();
    const storage = {
      get: jest.fn(() => ({ id: 's1', type: 'local', config: {} })),
      upload: jest.fn(async () => { controller.abort(Object.assign(new Error('Application shutting down'), { name: 'ExecutionShutdownError' })); throw new Error('Application shutting down'); })
    };
    const adapter = new BackupService(database, storage as any, { notify: jest.fn() } as any, realtime);
    jest.spyOn(adapter as any, 'listAvailableTables').mockResolvedValue({ tables: ['table'], views: [] });
    jest.spyOn(adapter as any, 'dump').mockImplementation(async (...args: any[]) => { fs.writeFileSync(args[1], '-- MySQL dump\nCREATE TABLE t (id INT);\n-- Dump completed\n'); });
    const outcome = await adapter.executePair(context, controller.signal);
    expect(outcome.status).toBe('interrupted');
    expect(outcome.failedStage).toBe('uploading');
    const row = database.db.prepare('SELECT status,error_message FROM backup_runs WHERE id=?').get(outcome.runId) as any;
    expect(row.status).toBe('interrupted');
    expect(row.error_message).toMatch(/^Application shutting down/);
    expect(row.error_message).toMatch(/remote artifact may exist/i);
    expect(outcome.cleanupWarnings.join(' ')).toMatch(/during uploading/i);
  });

  it('gives running rows a stage warning at shutdown and keeps an existing error', () => {
    const adapter = new BackupService(database, {} as any, {} as any, realtime);
    const now = database.now();
    const insert = database.db.prepare('INSERT INTO backup_runs (id,job_id,status,started_at,error_message) VALUES (?,?,?,?,?)');
    insert.run('dumping-run', 'j', 'running', now, null);
    insert.run('uploading-run', 'j', 'running', now, 'Earlier provider timeout');
    insert.run('rotating-run', 'j', 'success', now, null);
    const live = (adapter as any).liveProcessState as Map<string, any>;
    for (const [id, stage] of [['dumping-run', 'dumping'], ['uploading-run', 'uploading'], ['rotating-run', 'rotating']]) live.set(id, { id, jobId: 'j', jobName: 'job', status: 'running', stage, startedAt: now, updatedAt: now, logs: [] });
    adapter.onApplicationShutdown('SIGTERM');
    const rows = Object.fromEntries((database.db.prepare('SELECT id,status,error_message FROM backup_runs').all() as any[]).map(row => [row.id, row]));
    expect(rows['dumping-run'].status).toBe('failed');
    expect(rows['dumping-run'].error_message).toMatch(/Application shutting down \(SIGTERM\) during dumping/);
    expect(rows['dumping-run'].error_message).toMatch(/No remote artifact was written/i);
    expect(rows['uploading-run'].error_message).toMatch(/^Earlier provider timeout/);
    expect(rows['uploading-run'].error_message).toMatch(/remote artifact may exist/i);
    expect(rows['rotating-run'].status).toBe('success');
    expect(rows['rotating-run'].error_message).toMatch(/retention was interrupted/i);
  });
});
