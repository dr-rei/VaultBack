import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConflictException } from '@nestjs/common';
import { BackupService } from '../src/backup/backup.service';
import { DatabaseService } from '../src/database/database.service';
import { StorageService } from '../src/storage/storage.service';
import { StorageController } from '../src/storage/storage.controller';
import { BackupController } from '../src/backup/backup.controller';
import { ExecutionService } from '../src/backup/execution.service';
import { ExecutionStore } from '../src/backup/execution.store';

const conflict = (action: () => unknown) => {
  try { action(); } catch (error) { expect(error).toBeInstanceOf(ConflictException); return (error as ConflictException).getResponse() as any; }
  throw new Error('Expected a 409 conflict');
};

describe('reference checks before deleting a schedule, connection or storage target', () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let store: DatabaseService;
  let storage: StorageService;
  let backups: BackupService;
  let storageId: string;
  let localDir: string;
  const realtime = { publish: jest.fn(), publishThrottled: jest.fn(), publishToUser: jest.fn() } as any;

  beforeEach(async () => {
    previousDataDir = process.env.DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-delete-refs-'));
    process.env.DATA_DIR = dataDir;
    store = new DatabaseService();
    await store.onModuleInit();
    storage = new StorageService(store, realtime);
    backups = new BackupService(store, storage, {} as any, realtime);
    store.db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('connection', 'Production source', 'mysql', '127.0.0.1', 3306, 'tester', store.encrypt('secret'), 'sample', store.now());
    localDir = path.join(dataDir, 'backups', 'archive');
    fs.mkdirSync(localDir, { recursive: true });
    storageId = String(storage.save({ name: 'Archive disk', type: 'local', config: { path: localDir } })!.id);
  });

  afterEach(() => {
    store.onModuleDestroy();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function addJob(name = 'Nightly') {
    return backups.saveJobV2({ name, connectionIds: ['connection'], storageTargetIds: [storageId], databaseScope: 'selected', databaseSelections: [{ connectionId: 'connection', databases: ['sample'] }], cronExpression: '0 2 * * *' });
  }

  function addRun(jobId: string, id = 'run-one') {
    const folder = `schedule-${jobId}-connection`;
    fs.mkdirSync(path.join(localDir, folder), { recursive: true });
    fs.writeFileSync(path.join(localDir, folder, `${id}.sql`), '-- MySQL dump\n-- Dump completed\n');
    store.db.prepare('INSERT INTO backup_runs (id,job_id,status,started_at,finished_at,filename,storage_folder,storage_target_id,database_connection_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, jobId, 'success', store.now(), store.now(), `${id}.sql`, folder, storageId, 'connection');
  }

  it('deletes a schedule without runs outright', () => {
    const job = addJob();
    expect(backups.deleteJob(job.id)).toMatchObject({ ok: true, archived: false });
    expect(store.db.prepare('SELECT id FROM backup_jobs WHERE id=?').get(job.id)).toBeUndefined();
  });

  it('refuses to delete a schedule that has runs and lists the reference counts', () => {
    const job = addJob();
    addRun(job.id);
    const response = conflict(() => backups.deleteJob(job.id));
    expect(response.references).toMatchObject({ kind: 'schedule', name: 'Nightly', history: { runs: 1 } });
    expect(response.message).toMatch(/1 backup run/);
    expect(store.db.prepare('SELECT id FROM backup_jobs WHERE id=?').get(job.id)).toBeTruthy();
    expect(conflict(() => backups.deleteJob(job.id, { mode: 'archive', confirmName: 'nightly' })).message).toMatch(/Type the name/);
    expect(conflict(() => backups.deleteJob(job.id, { confirmName: 'Nightly' })).message).toMatch(/archive/i);
  });

  it('archives a schedule with runs after the typed name and keeps the run downloadable', async () => {
    const job = addJob();
    addRun(job.id);
    expect(backups.deleteJob(job.id, { mode: 'archive', confirmName: 'Nightly' })).toMatchObject({ ok: true, archived: true });
    expect(store.db.prepare('SELECT enabled,next_run_at,archived_at FROM backup_jobs WHERE id=?').get(job.id)).toMatchObject({ enabled: 0, next_run_at: null, archived_at: expect.any(String) });
    expect(backups.listJobsV2().map((item: any) => item.id)).not.toContain(job.id);
    expect(backups.listJobsPageV2({}).items.map((item: any) => item.id)).not.toContain(job.id);
    expect(backups.runsPage({}).items.map((item: any) => item.id)).toContain('run-one');
    const download = await backups.downloadRun('run-one');
    expect(fs.readFileSync(download.path, 'utf8')).toContain('Dump completed');
    store.db.prepare('INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('admin', 'admin', 'dummy', 'admin', store.now());
    expect(() => new ExecutionService(new ExecutionStore(store)).enqueue(job.id, 'manual', { userId: 'admin' })).toThrow(/archived/i);
    expect(() => backups.saveJobV2({ id: job.id, name: 'Nightly', connectionIds: ['connection'], storageTargetIds: [storageId], databaseScope: 'selected', databaseSelections: [{ connectionId: 'connection', databases: ['sample'] }], cronExpression: '0 2 * * *' })).toThrow(/archived/i);
  });

  it('refuses a connection or storage target delete while a schedule uses it, even with confirmation', () => {
    addJob();
    const connection = conflict(() => backups.deleteConnection('connection', { mode: 'archive', confirmName: 'Production source' }));
    expect(connection.references).toMatchObject({ kind: 'connection', blocking: { schedules: 1 } });
    expect(connection.message).toMatch(/1 schedule/);
    const target = conflict(() => storage.delete(storageId, { mode: 'archive', confirmName: 'Archive disk' }));
    expect(target.references).toMatchObject({ kind: 'storage', blocking: { schedules: 1 } });
    expect(store.db.prepare('SELECT id FROM database_connections WHERE id=?').get('connection')).toBeTruthy();
    expect(store.db.prepare('SELECT id FROM storage_targets WHERE id=?').get(storageId)).toBeTruthy();
  });

  it('archives a connection and storage target that only run history references, keeping downloads working', async () => {
    const job = addJob();
    addRun(job.id);
    backups.deleteJob(job.id, { mode: 'archive', confirmName: 'Nightly' });

    const connectionRefs = conflict(() => backups.deleteConnection('connection')).references;
    expect(connectionRefs.blocking).toEqual({});
    expect(connectionRefs.history).toMatchObject({ runs: 1, archivedSchedules: 1 });
    expect(backups.deleteConnection('connection', { mode: 'archive', confirmName: 'Production source' })).toMatchObject({ archived: true });
    expect(backups.listConnections().map((item: any) => item.id)).not.toContain('connection');

    expect(conflict(() => storage.delete(storageId)).references).toMatchObject({ history: { runs: 1 } });
    expect(storage.delete(storageId, { mode: 'archive', confirmName: 'Archive disk' })).toMatchObject({ archived: true });
    expect(storage.list().map(item => item.id)).not.toContain(storageId);
    expect(storage.listPage({}).items.map(item => item.id)).not.toContain(storageId);

    const download = await backups.downloadRun('run-one');
    expect(fs.readFileSync(download.path, 'utf8')).toContain('Dump completed');
    expect(() => addJob('New schedule')).toThrow(/no longer exists|archived/i);
  });

  it('deletes an unreferenced connection and storage target outright', () => {
    expect(backups.deleteConnection('connection')).toMatchObject({ ok: true, archived: false });
    expect(storage.delete(storageId)).toMatchObject({ ok: true, archived: false });
    expect(store.db.prepare('SELECT id FROM database_connections WHERE id=?').get('connection')).toBeUndefined();
    expect(store.db.prepare('SELECT id FROM storage_targets WHERE id=?').get(storageId)).toBeUndefined();
  });

  it('reports references for the delete dialog', () => {
    const job = addJob();
    addRun(job.id);
    expect(backups.jobReferences(job.id)).toMatchObject({ kind: 'schedule', name: 'Nightly', blocking: {}, history: { runs: 1 } });
    expect(backups.connectionReferences('connection')).toMatchObject({ blocking: { schedules: 1 }, history: { runs: 1 } });
    expect(storage.references(storageId)).toMatchObject({ blocking: { schedules: 1 }, history: { runs: 1 } });
  });

  it('audits storage target and connection saves and deletes without secrets', () => {
    const audit = jest.fn();
    const auth = { requireAdmin: jest.fn(() => ({ user_id: 'admin' })) };
    const storageController = new StorageController(storage, auth as any, { audit } as any);
    const saved = storageController.save({} as any, { name: 'Off-site', type: 'local', config: { path: localDir, password: 'do-not-log' } } as any);
    storageController.delete({} as any, String(saved!.id), {} as any);
    const backupController = new BackupController(backups, auth as any, {} as any, { audit } as any);
    jest.spyOn(backups, 'saveConnection').mockReturnValue({ id: 'connection-two', name: 'Reporting' } as any);
    backupController.saveConnection({} as any, { name: 'Reporting', host: 'db', username: 'u', password: 'do-not-log' } as any);
    backupController.deleteConnection({} as any, 'connection', {} as any);
    const actions = audit.mock.calls.map(call => call[1]);
    expect(actions).toEqual(['storage.save', 'storage.delete', 'connection.save', 'connection.delete']);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('do-not-log');
  });
});
