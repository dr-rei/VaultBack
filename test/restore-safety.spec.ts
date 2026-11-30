import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import { BackupService } from '../src/backup/backup.service';
import { DatabaseService } from '../src/database/database.service';
import { RestoreDto } from '../src/common/request-dtos';

describe('restore safety', () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let store: DatabaseService;
  let backups: BackupService;
  let storage: any;
  let system: any;
  let existing: Set<string>;
  let executeMysql: jest.SpyInstance;
  let restoreSql: jest.SpyInstance;
  let verifyRestore: jest.SpyInstance;
  const actor = { userId: 'admin-user' };

  beforeEach(async () => {
    previousDataDir = process.env.DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-restore-'));
    process.env.DATA_DIR = dataDir;
    store = new DatabaseService();
    await store.onModuleInit();
    storage = { get: jest.fn(id => ({ id })), download: jest.fn() };
    system = { audit: jest.fn(), notify: jest.fn() };
    backups = new BackupService(store, storage, system, {} as any);
    const insertConnection = store.db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    insertConnection.run('source', 'Production', 'mysql', 'db.internal', 3306, 'tester', store.encrypt(''), 'sample', store.now());
    insertConnection.run('alias', 'Production alias', 'mysql', 'DB.internal', 3306, 'tester', store.encrypt(''), 'sample', store.now());
    insertConnection.run('target', 'Staging', 'mysql', 'staging.internal', 3306, 'tester', store.encrypt(''), 'sample', store.now());
    store.db.prepare('INSERT INTO storage_targets (id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('storage', 'Local', 'local', store.encrypt({ path: dataDir }), store.now());
    const job = backups.saveJobV2({ name: 'Nightly', connectionIds: ['source'], storageTargetIds: ['storage'], databaseScope: 'selected', databaseSelections: [{ connectionId: 'source', databases: ['sample'] }], cronExpression: '0 2 * * *' });
    const content = Buffer.from('CREATE TABLE `sample`.`items` (`id` int);');
    const file = path.join(dataDir, 'artifact.sql');
    fs.writeFileSync(file, content);
    storage.download.mockImplementation(async () => ({ path: file, cleanup: false }));
    store.db.prepare(`INSERT INTO backup_runs (id,job_id,status,started_at,filename,storage_target_id,database_connection_id,database_names,database_scope,backup_layout,backup_objects,expected_objects,compression,backup_encryption,insert_mode,connection_engine,sha256)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('run', job.id, 'success', store.now(), 'backup.sql', 'storage', 'source', '["sample"]', 'selected', 'single', '{}', '{"sample":["items"]}', 'none', 'none', 'extended', 'mysql', crypto.createHash('sha256').update(content).digest('hex'));
    existing = new Set(['mysql', 'sample']);
    jest.spyOn(backups as any, 'withNativeDatabaseConnection').mockImplementation(async (_connection: any, action: any) => action({ query: async () => [[...existing].map(name => ({ Database: name }))] }));
    executeMysql = jest.spyOn(backups as any, 'executeMysql').mockImplementation(async (_connection: any, statement: any) => {
      const match = /^(CREATE|DROP) DATABASE (?:IF NOT EXISTS )?`([^`]+)`$/.exec(String(statement));
      if (match?.[1] === 'CREATE') { if (existing.has(match[2])) throw new Error('database exists'); existing.add(match[2]); }
      if (match?.[1] === 'DROP') existing.delete(match[2]);
    });
    // An overwrite of an existing target now takes a safety dump first (see restore-preflight.spec.ts); mock the dump client here.
    jest.spyOn(backups as any, 'dumpWithArgs').mockImplementation(async (_connection: any, output: any) => { fs.writeFileSync(output, '-- MySQL dump\nCREATE DATABASE `sample`;\n-- Dump completed\n'); });
    restoreSql = jest.spyOn(backups as any, 'restoreSql').mockResolvedValue(undefined);
    verifyRestore = jest.spyOn(backups as any, 'verifyRestore').mockResolvedValue({ status: 'passed', message: 'Verified', details: [] });
  });

  afterEach(() => {
    store.onModuleDestroy();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const restoreReports = () => store.db.prepare("SELECT status,message,details_json as detailsJson FROM verification_reports WHERE run_id='run' AND kind='restore'").all() as any[];
  const auditResults = () => system.audit.mock.calls.filter((call: any[]) => call[1] === 'backup.restore').map((call: any[]) => ({ userId: call[0], entityId: call[3], ...call[4] }));

  it('rejects a missing or unknown mode instead of defaulting to overwrite', async () => {
    await expect(backups.restoreRun('run', { connectionId: 'target', confirmDatabaseName: 'sample' }, actor)).rejects.toThrow(/restore mode/i);
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'replace', confirmDatabaseName: 'sample' }, actor)).rejects.toThrow(/restore mode/i);
    expect(restoreSql).not.toHaveBeenCalled();
    expect(auditResults()).toEqual([
      expect.objectContaining({ userId: 'admin-user', entityId: 'run', result: 'rejected' }),
      expect.objectContaining({ userId: 'admin-user', entityId: 'run', result: 'rejected' })
    ]);
  });

  it('always refuses an existing database name in new mode, even with the legacy flag', async () => {
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'new', databaseName: 'sample', overwriteConfirmed: true }, actor)).rejects.toThrow(/already exists/);
    expect(executeMysql).not.toHaveBeenCalled();
    expect(restoreSql).not.toHaveBeenCalled();
  });

  it('requires the typed target database name for an overwrite, checked on the server', async () => {
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'overwrite', overwriteConfirmed: true }, actor)).rejects.toThrow(/Type the target database name/);
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'overwrite', confirmDatabaseName: 'other' }, actor)).rejects.toThrow(/Type the target database name/);
    expect(restoreSql).not.toHaveBeenCalled();
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'overwrite', confirmDatabaseName: ' sample ' }, actor)).resolves.toMatchObject({ ok: true, mode: 'overwrite' });
    expect(restoreSql).toHaveBeenCalledTimes(1);
    expect(auditResults().at(-1)).toMatchObject({ userId: 'admin-user', entityId: 'run', result: 'succeeded', mode: 'overwrite', destinationConnectionId: 'target', databases: ['sample'] });
  });

  it('refuses to overwrite the source database, including through another record for the same server', async () => {
    await expect(backups.restoreRun('run', { connectionId: 'source', mode: 'overwrite', confirmDatabaseName: 'sample' }, actor)).rejects.toThrow(/source database/);
    await expect(backups.restoreRun('run', { connectionId: 'alias', mode: 'overwrite', confirmDatabaseName: 'sample' }, actor)).rejects.toThrow(/source database/);
    expect(restoreSql).not.toHaveBeenCalled();
    await expect(backups.restoreRun('run', { connectionId: 'source', mode: 'new', databaseName: 'sample_copy' }, actor)).resolves.toMatchObject({ ok: true, mode: 'new', database: 'sample_copy' });
  });

  it('drops the database a failed new-name restore created and records the failure', async () => {
    restoreSql.mockRejectedValue(new Error('import failed'));
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'new', databaseName: 'sample_copy' }, actor)).rejects.toThrow(/import failed/);
    expect(existing.has('sample_copy')).toBe(false);
    expect(executeMysql).toHaveBeenCalledWith(expect.anything(), 'DROP DATABASE `sample_copy`');
    const [report] = restoreReports();
    expect(report).toMatchObject({ status: 'failed', message: expect.stringContaining('import failed') });
    expect(JSON.parse(report.detailsJson)).toMatchObject({ mode: 'new', destinationConnectionId: 'target', createdDatabases: ['sample_copy'], droppedDatabases: ['sample_copy'], cleanupWarnings: [] });
    expect(auditResults().at(-1)).toMatchObject({ result: 'failed', mode: 'new', destinationConnectionId: 'target', databases: ['sample_copy'] });
  });

  it('keeps a visible warning when cleanup of a created database fails', async () => {
    verifyRestore.mockResolvedValue({ status: 'failed', message: 'missing items', details: [] });
    executeMysql.mockImplementation(async (_connection: any, statement: any) => {
      if (String(statement).startsWith('DROP')) throw new Error('drop denied');
      existing.add('sample_copy');
    });
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'new', databaseName: 'sample_copy' }, actor)).rejects.toThrow(/cleanup also failed.*sample_copy.*drop denied/);
    const details = JSON.parse(restoreReports().at(-1).detailsJson);
    expect(details.droppedDatabases).toEqual([]);
    expect(details.cleanupWarnings[0]).toMatch(/sample_copy: drop denied/);
  });

  it('drops only overwrite-target databases that did not exist before and never a pre-existing one', async () => {
    store.db.prepare("UPDATE backup_runs SET database_names='[\"sample\",\"fresh\"]', expected_objects='{\"sample\":[\"items\"],\"fresh\":[\"items\"]}', database_scope='all' WHERE id='run'").run();
    restoreSql.mockImplementation(async () => { existing.add('fresh'); throw new Error('import failed midway'); });
    await expect(backups.restoreRun('run', { connectionId: 'target', mode: 'overwrite', confirmDatabaseName: 'sample, fresh' }, actor)).rejects.toThrow(/import failed midway.*sample.*partially restored/);
    expect(existing.has('fresh')).toBe(false);
    expect(existing.has('sample')).toBe(true);
    expect(executeMysql).not.toHaveBeenCalledWith(expect.anything(), 'DROP DATABASE `sample`');
    expect(JSON.parse(restoreReports().at(-1).detailsJson)).toMatchObject({ createdDatabases: ['fresh'], droppedDatabases: ['fresh'], preexistingDatabases: ['sample'] });
  });

  it('accepts the typed confirmation field and rejects the legacy boolean in the request contract', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const metadata = { type: 'body' as const, metatype: RestoreDto, data: '' };
    await expect(pipe.transform({ connectionId: 'target', mode: 'overwrite', confirmDatabaseName: 'sample' }, metadata)).resolves.toMatchObject({ confirmDatabaseName: 'sample' });
    await expect(pipe.transform({ connectionId: 'target', mode: 'overwrite', overwriteConfirmed: true }, metadata)).rejects.toThrow();
    await expect(pipe.transform({ connectionId: 'target' }, metadata)).rejects.toThrow();
  });
});
