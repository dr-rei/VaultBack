import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { DatabaseService } from '../src/database/database.service';
import { ExecutionStore } from '../src/backup/execution.store';
import { ExecutionService } from '../src/backup/execution.service';
import { StorageService } from '../src/storage/storage.service';
import { BackupService } from '../src/backup/backup.service';
import { applyRetention } from '../src/backup/retention';

describe('retention by recorded run', () => {
  let database: DatabaseService; let directory: string; let previous: string | undefined; let storageRoot: string; let storage: StorageService;
  const folder = 'schedule-j-c1';
  const s3Target: any = { id: 's3', name: 'locked', type: 's3', config: { bucket: 'test-bucket', accessKeyId: 'k', secretAccessKey: 's', objectLockRequired: true, retentionDays: 30 } };
  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-retention-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit(); storage = new StorageService(database, {} as any);
    storageRoot = path.join(directory, 'backups'); fs.mkdirSync(path.join(storageRoot, folder), { recursive: true });
    const db = database.db; const now = database.now();
    db.prepare('INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('admin','admin','dummy','admin',now);
    db.prepare('INSERT INTO database_connections(id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c1', 'source', 'mysql', 'localhost', 3306, 'u', database.encrypt('dummy'), 'db', now);
    db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s1', 'local', 'local', database.encrypt({ path: storageRoot }), now);
    db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s3', 'locked', 's3', database.encrypt(s3Target.config), now);
    db.prepare('INSERT INTO backup_jobs(id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,retention_count,created_at) VALUES (?,?,?,?,?,?,?,?)').run('j', 'job', 'c1', 's1', '0 0 * * *', 'backup', 1, now);
    db.prepare('INSERT INTO backup_job_connections(job_id,connection_id,database_names,position) VALUES (?,?,?,?)').run('j', 'c1', '["db"]', 0);
    db.prepare('INSERT INTO backup_job_storages(job_id,storage_target_id,position) VALUES (?,?,?)').run('j', 's1', 0);
  });
  afterEach(async () => { jest.restoreAllMocks(); await database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  const localTarget = () => ({ id: 's1', name: 'local', type: 'local', config: { path: storageRoot } } as any);
  const addRun = (id: string, filename: string, sequence: number | null, targetId = 's1', write = true) => {
    database.db.prepare('INSERT INTO backup_runs(id,job_id,status,started_at,finished_at,filename,storage_target_id,storage_folder,verification_status,artifact_sequence) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, 'j', 'success', database.now(), database.now(), filename, targetId, folder, 'verified', sequence);
    if (write) fs.writeFileSync(path.join(storageRoot, folder, filename), 'dump');
  };
  const status = (id: string) => (database.db.prepare('SELECT status FROM backup_runs WHERE id=?').get(id) as any)?.status;

  it('ranks by the artifact sequence, not the filename clock, and never removes the run just recorded', async () => {
    addRun('older', 'backup-2030-01-01.sql', 1);
    addRun('current', 'backup-2020-01-01.sql', 2);
    const outcome = await applyRetention(database, storage, { jobId: 'j', runId: 'current', target: localTarget(), storageFolder: folder, retentionCount: 1 });
    expect(outcome.removed).toEqual(['backup-2030-01-01.sql']);
    expect(status('current')).toBe('success'); expect(status('older')).toBe('expired');
    expect(fs.existsSync(path.join(storageRoot, folder, 'backup-2020-01-01.sql'))).toBe(true);
  });

  it('removes older runs recorded under a previous filename prefix and leaves unrecorded files alone', async () => {
    addRun('renamed', 'old-prefix-1.sql', 1);
    addRun('legacy', 'old-prefix-0.sql', null);
    fs.writeFileSync(path.join(storageRoot, folder, 'backup-untracked.sql'), 'not recorded');
    addRun('current', 'backup-new.sql', 2);
    const outcome = await applyRetention(database, storage, { jobId: 'j', runId: 'current', target: localTarget(), storageFolder: folder, retentionCount: 1 });
    expect(outcome.removed.sort()).toEqual(['old-prefix-0.sql', 'old-prefix-1.sql']);
    expect(status('renamed')).toBe('expired'); expect(status('legacy')).toBe('expired');
    expect(fs.existsSync(path.join(storageRoot, folder, 'backup-untracked.sql'))).toBe(true);
    expect(outcome.message).toMatch(/Removed 2 older backups/);
  });

  it('keeps the newest runs within the retention count', async () => {
    addRun('a', 'a.sql', 1); addRun('b', 'b.sql', 2); addRun('c', 'c.sql', 3);
    const outcome = await applyRetention(database, storage, { jobId: 'j', runId: 'c', target: localTarget(), storageFolder: folder, retentionCount: 2 });
    expect(outcome.removed).toEqual(['a.sql']); expect(status('b')).toBe('success');
  });

  it('reports a warning when a deletion fails instead of claiming nothing needed removal', async () => {
    addRun('older', 'older.sql', 1); addRun('current', 'current.sql', 2);
    jest.spyOn(storage, 'removeArtifact').mockRejectedValue(new Error('permission denied'));
    const outcome = await applyRetention(database, storage, { jobId: 'j', runId: 'current', target: localTarget(), storageFolder: folder, retentionCount: 1 });
    expect(outcome.warnings.join(' ')).toMatch(/Retention incomplete.*permission denied/);
    expect(outcome.message).not.toMatch(/No older backups needed removal/);
    expect(status('older')).toBe('success');
  });

  it('skips retention on an Object Lock target without any DeleteObject call and warns', async () => {
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    addRun('older', 'older.sql', 1, 's3', false); addRun('current', 'current.sql', 2, 's3', false);
    const outcome = await applyRetention(database, storage, { jobId: 'j', runId: 'current', target: s3Target, storageFolder: folder, retentionCount: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(outcome.skipped).toMatch(/Object Lock/);
    expect(outcome.warnings.join(' ')).toMatch(/Retention skipped.*Object Lock.*1 older backup/);
    expect(outcome.message).not.toMatch(/No older backups needed removal/);
    expect(status('older')).toBe('success');
  });

  it('refuses to delete an artifact on an Object Lock target directly', async () => {
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    await expect(storage.removeArtifact(s3Target, 'older.sql', folder)).rejects.toThrow(/Object Lock/);
    expect(send).not.toHaveBeenCalled();
  });

  it('deletes the recorded S3 key on an unlocked target', async () => {
    const commands: any[] = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => { commands.push(command); return {}; }) as any);
    const target = { ...s3Target, config: { ...s3Target.config, objectLockRequired: false } };
    await expect(storage.removeArtifact(target, 'older.sql', folder, 's3://test-bucket/custom/older.sql')).resolves.toBe('removed');
    expect(commands.map(command => command.constructor.name)).toEqual(['DeleteObjectsCommand']);
    expect(commands[0].input.Delete.Objects).toEqual([{ Key: 'custom/older.sql' }]);
  });

  it('keeps the new run successful after retention and does not resurrect an expired status', async () => {
    addRun('older', 'zzzz-older.sql', null);
    const execution = new ExecutionService(new ExecutionStore(database)); const store = new ExecutionStore(database);
    const queued = execution.enqueue('j', 'manual', { userId: 'admin' });
    const context = store.startAttempt(queued.pairs[0].id);
    const adapter = new BackupService(database, storage, {} as any, { publish: jest.fn(), publishThrottled: jest.fn() } as any);
    jest.spyOn(adapter as any, 'listAvailableTables').mockResolvedValue({ tables: ['t'], views: [] });
    jest.spyOn(adapter as any, 'dump').mockImplementation(async (...args: any[]) => { fs.writeFileSync(args[1], '-- MySQL dump\nCREATE TABLE t (id INT);'); });
    const outcome = await adapter.executePair(context, new AbortController().signal);
    expect(outcome.status).toBe('success');
    const current = database.db.prepare('SELECT status,artifact_sequence as sequence,filename FROM backup_runs WHERE id=?').get(outcome.runId) as any;
    expect(current.status).toBe('success'); expect(Number(current.sequence)).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(storageRoot, folder, current.filename))).toBe(true);
    expect(status('older')).toBe('expired');
    const logs = (adapter as any).liveProcessState.get(outcome.runId)?.logs.map((entry: any) => entry.message || entry).join('\n') || '';
    expect(logs).toMatch(/Removed 1 older backup/);
    await execution.drain?.();
  });
});

describe('Object Lock', () => {
  let database: DatabaseService; let directory: string; let previous: string | undefined; let storage: StorageService;
  const config = { bucket: 'test-bucket', accessKeyId: 'k', secretAccessKey: 's', objectLockRequired: true, retentionDays: 30 };
  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-lock-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit(); storage = new StorageService(database, { publish: jest.fn() } as any);
  });
  afterEach(async () => { jest.restoreAllMocks(); await database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  it('uploads with COMPLIANCE mode and a retain-until date from the configured days', async () => {
    const file = path.join(directory, 'a.sql'); fs.writeFileSync(file, 'dump');
    const commands: any[] = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => { commands.push(command); return command.constructor.name === 'HeadObjectCommand' ? { ContentLength: 4 } : {}; }) as any);
    const before = Date.now();
    await storage.upload({ id: 's3', name: 'locked', type: 's3', config } as any, file, 'a.sql', 'folder');
    const put = commands.find(command => command.constructor.name === 'PutObjectCommand');
    expect(put.input.ObjectLockMode).toBe('COMPLIANCE');
    const until = new Date(put.input.ObjectLockRetainUntilDate).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 30 * 86400000);
    expect(until).toBeLessThanOrEqual(Date.now() + 30 * 86400000);
  });

  it('labels a target immutable only after a health check confirms Object Lock on the bucket', async () => {
    const saved = storage.save({ name: 'locked', type: 's3', config } as any) as any;
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(false);
    const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => command.constructor.name === 'GetObjectLockConfigurationCommand' ? { ObjectLockConfiguration: {} } : {}) as any);
    await expect(storage.health(storage.get(saved.id))).rejects.toThrow(/Object Lock is required but is not enabled/);
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(false);
    send.mockImplementation((async (command: any) => command.constructor.name === 'GetObjectLockConfigurationCommand' ? { ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } } : {}) as any);
    await storage.health(storage.get(saved.id));
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(true);
  });

  it('drops the immutable label when the target configuration changes until it is checked again', async () => {
    const saved = storage.save({ name: 'locked', type: 's3', config } as any) as any;
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => command.constructor.name === 'GetObjectLockConfigurationCommand' ? { ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } } : {}) as any);
    await storage.health(storage.get(saved.id));
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(true);
    storage.save({ id: saved.id, name: 'locked', type: 's3', config: { ...config, bucket: 'other-bucket' } } as any);
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(false);
    storage.save({ id: saved.id, name: 'renamed', type: 's3', config: { ...config, bucket: 'other-bucket', accessKeyId: '', secretAccessKey: '' } } as any);
    await storage.health(storage.get(saved.id));
    storage.save({ id: saved.id, name: 'renamed again', type: 's3', config: { ...config, bucket: 'other-bucket', accessKeyId: '', secretAccessKey: '' } } as any);
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(true);
  });

  it('does not label a target without Object Lock as immutable', async () => {
    const saved = storage.save({ name: 'plain', type: 's3', config: { ...config, objectLockRequired: false } } as any) as any;
    jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    await storage.health(storage.get(saved.id));
    expect(storage.immutabilityStatus(saved.id).providerEnforced).toBe(false);
  });
});
