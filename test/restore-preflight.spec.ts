import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationPipe } from '@nestjs/common';
import { BackupService } from '../src/backup/backup.service';
import { DatabaseService } from '../src/database/database.service';
import { RestorePreflightDto } from '../src/common/request-dtos';

const DUMP = '-- MySQL dump 10.13\nCREATE DATABASE `sample`;\nCREATE TABLE `sample`.`items` (`id` int);\n-- Dump completed on 2026-11-26 10:00:00\n';

describe('restore preflight and safety dump', () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let previousKeep: string | undefined;
  let store: DatabaseService;
  let backups: BackupService;
  let storage: any;
  let system: any;
  let existing: Set<string>;
  let restoreSql: jest.SpyInstance;
  let dumpWithArgs: jest.SpyInstance;
  let dumpContent: string;
  let order: string[];
  const actor = { userId: 'admin-user' };

  beforeEach(async () => {
    previousDataDir = process.env.DATA_DIR;
    previousKeep = process.env.RESTORE_SAFETY_DUMP_KEEP;
    delete process.env.RESTORE_SAFETY_DUMP_KEEP;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-preflight-'));
    process.env.DATA_DIR = dataDir;
    store = new DatabaseService();
    await store.onModuleInit();
    storage = { get: jest.fn(id => ({ id })), download: jest.fn() };
    system = { audit: jest.fn(), notify: jest.fn() };
    backups = new BackupService(store, storage, system, {} as any);
    const insertConnection = store.db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    insertConnection.run('source', 'Production', 'mysql', 'db.internal', 3306, 'tester', store.encrypt(''), 'sample', store.now());
    insertConnection.run('target', 'Staging', 'mysql', 'staging.internal', 3306, 'tester', store.encrypt(''), 'sample', store.now());
    store.db.prepare('INSERT INTO storage_targets (id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('storage', 'Local', 'local', store.encrypt({ path: dataDir }), store.now());
    const job = backups.saveJobV2({ name: 'Nightly', connectionIds: ['source'], storageTargetIds: ['storage'], databaseScope: 'selected', databaseSelections: [{ connectionId: 'source', databases: ['sample'] }], cronExpression: '0 2 * * *' });
    const content = Buffer.from('CREATE TABLE `sample`.`items` (`id` int);');
    const file = path.join(dataDir, 'artifact.sql');
    fs.writeFileSync(file, content);
    storage.download.mockImplementation(async () => ({ path: file, cleanup: false }));
    store.db.prepare(`INSERT INTO backup_runs (id,job_id,status,started_at,filename,storage_target_id,database_connection_id,database_names,database_scope,backup_layout,backup_objects,expected_objects,compression,backup_encryption,insert_mode,connection_engine,sha256,size_bytes,verification_status,verification_message)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('run', job.id, 'success', store.now(), 'backup.sql', 'storage', 'source', '["sample"]', 'selected', 'single', '{}', '{"sample":["items","items_view"]}', 'none', 'none', 'extended', 'mysql', crypto.createHash('sha256').update(content).digest('hex'), content.length, 'passed', 'Archive opened and SQL content verified');
    existing = new Set(['mysql', 'sample']);
    order = [];
    const query = async (sql: string) => {
      if (sql === 'SHOW DATABASES') return [[...existing].map(name => ({ Database: name }))];
      if (/information_schema\.TABLES/i.test(sql)) return [[{ databaseName: 'sample', tableType: 'BASE TABLE', objectCount: 4, totalBytes: 2048 }, { databaseName: 'sample', tableType: 'VIEW', objectCount: 1, totalBytes: 0 }]];
      if (/information_schema\.ROUTINES/i.test(sql)) return [[{ databaseName: 'sample', objectCount: 2 }]];
      if (/information_schema\.TRIGGERS/i.test(sql)) return [[{ databaseName: 'sample', objectCount: 1 }]];
      if (/information_schema\.EVENTS/i.test(sql)) return [[]];
      return [[]];
    };
    jest.spyOn(backups as any, 'withNativeDatabaseConnection').mockImplementation(async (_connection: any, action: any) => action({ query }));
    jest.spyOn(backups as any, 'executeMysql').mockImplementation(async (_connection: any, statement: any) => {
      const match = /^(CREATE|DROP) DATABASE `([^`]+)`$/.exec(String(statement));
      if (match?.[1] === 'CREATE') { if (existing.has(match[2])) throw new Error('database exists'); existing.add(match[2]); }
      if (match?.[1] === 'DROP') existing.delete(match[2]);
    });
    dumpContent = DUMP;
    dumpWithArgs = jest.spyOn(backups as any, 'dumpWithArgs').mockImplementation(async (_connection: any, output: any) => { order.push('dump'); fs.writeFileSync(output, dumpContent); });
    restoreSql = jest.spyOn(backups as any, 'restoreSql').mockImplementation(async () => { order.push('restore'); });
    jest.spyOn(backups as any, 'verifyRestore').mockResolvedValue({ status: 'passed', message: 'Verified', details: [] });
  });

  afterEach(() => {
    store.onModuleDestroy();
    if (previousDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousDataDir;
    if (previousKeep === undefined) delete process.env.RESTORE_SAFETY_DUMP_KEEP; else process.env.RESTORE_SAFETY_DUMP_KEEP = previousKeep;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const check = (report: any, id: string) => report.checks.find((item: any) => item.id === id);
  const auditResults = () => system.audit.mock.calls.filter((call: any[]) => call[1] === 'backup.restore').map((call: any[]) => call[4]);
  const safetyDir = () => path.join(dataDir, 'safety-dumps', 'target', 'sample');
  const safetyFiles = () => fs.existsSync(safetyDir()) ? fs.readdirSync(safetyDir()).filter(name => name.endsWith('.sql.gz')).sort() : [];
  const overwrite = { connectionId: 'target', mode: 'overwrite', confirmDatabaseName: 'sample' };

  it('passes a new-name restore whose target does not exist and reports artifact, objects and free space', async () => {
    const report = await backups.preflightRestore('run', { connectionId: 'target', mode: 'new', databaseName: 'sample_copy' });
    expect(report.passed).toBe(true);
    expect(report.targets).toEqual([expect.objectContaining({ database: 'sample_copy', exists: false })]);
    expect(report.artifact).toMatchObject({ filename: 'backup.sql', checksum: 'recorded', verificationStatus: 'passed' });
    expect(report.objects).toEqual({ sample: ['items', 'items_view'] });
    expect(typeof report.freeSpace.localBytes).toBe('number');
    expect(report.freeSpace.destinationBytes).toBeNull();
    expect(report.safetyDump.required).toBe(false);
    expect(check(report, 'target').status).toBe('pass');
  });

  it('fails a new-name restore onto an existing database', async () => {
    const report = await backups.preflightRestore('run', { connectionId: 'target', mode: 'new', databaseName: 'sample' });
    expect(report.passed).toBe(false);
    expect(check(report, 'target')).toMatchObject({ status: 'fail', message: expect.stringMatching(/already exists/) });
  });

  it('reports size and object counts of an existing overwrite target and requires a safety dump', async () => {
    const report = await backups.preflightRestore('run', { connectionId: 'target', mode: 'overwrite' });
    expect(report.passed).toBe(true);
    expect(report.targets).toEqual([{ database: 'sample', exists: true, sizeBytes: 2048, tables: 4, views: 1, routines: 2, triggers: 1, events: 0 }]);
    expect(report.safetyDump).toMatchObject({ required: true, databases: ['sample'], keep: 3 });
    expect(report.freeSpace.requiredLocalBytes).toBeGreaterThanOrEqual(2048);
  });

  it('fails an overwrite of the source server and a backup without a recorded checksum', async () => {
    expect(check(await backups.preflightRestore('run', { connectionId: 'source', mode: 'overwrite' }), 'destination').status).toBe('fail');
    store.db.prepare("UPDATE backup_runs SET sha256=NULL WHERE id='run'").run();
    const report = await backups.preflightRestore('run', { connectionId: 'target', mode: 'new', databaseName: 'sample_copy' });
    expect(report.passed).toBe(false);
    expect(report.artifact.checksum).toBe('missing');
    expect(check(report, 'artifact').status).toBe('fail');
  });

  it('refuses the restore on the server when the preflight fails, before any change', async () => {
    jest.spyOn(backups as any, 'localFreeBytes').mockReturnValue(10);
    const report = await backups.preflightRestore('run', overwrite);
    expect(check(report, 'free-space').status).toBe('fail');
    await expect(backups.restoreRun('run', overwrite, actor)).rejects.toThrow(/preflight failed.*free space/i);
    expect(dumpWithArgs).not.toHaveBeenCalled();
    expect(restoreSql).not.toHaveBeenCalled();
    expect(auditResults().at(-1)).toMatchObject({ result: 'rejected' });
  });

  it('takes, verifies and records a safety dump of an existing target before overwriting it', async () => {
    const result: any = await backups.restoreRun('run', overwrite, actor);
    expect(order).toEqual(['dump', 'restore']);
    expect(dumpWithArgs.mock.calls[0][2]).toEqual(['--databases', 'sample']);
    const files = safetyFiles();
    expect(files).toHaveLength(1);
    const stored = path.join(safetyDir(), files[0]);
    expect(result.safetyDump).toMatchObject({ path: stored, databases: ['sample'], status: 'verified' });
    expect(result.safetyDump.sha256).toMatch(/^[a-f0-9]{64}$/);
    const report = store.db.prepare("SELECT status,message,details_json as detailsJson FROM verification_reports WHERE run_id='run' AND kind='safety_dump'").get() as any;
    expect(report.status).toBe('passed');
    expect(JSON.parse(report.detailsJson)).toMatchObject({ path: stored, destinationConnectionId: 'target', databases: ['sample'] });
    expect(auditResults().at(-1)).toMatchObject({ result: 'succeeded', safetyDump: expect.objectContaining({ path: stored }) });
  });

  it('does not take a safety dump when no overwrite target exists yet', async () => {
    existing.delete('sample');
    await expect(backups.restoreRun('run', overwrite, actor)).resolves.toMatchObject({ ok: true, safetyDump: null });
    expect(dumpWithArgs).not.toHaveBeenCalled();
  });

  it('does not start the overwrite when the safety dump fails', async () => {
    dumpWithArgs.mockRejectedValue(new Error('access denied for dump'));
    await expect(backups.restoreRun('run', overwrite, actor)).rejects.toThrow(/Safety dump.*access denied for dump/);
    expect(restoreSql).not.toHaveBeenCalled();
    expect(safetyFiles()).toEqual([]);
    expect(auditResults().at(-1)).toMatchObject({ result: 'failed', error: expect.stringMatching(/Safety dump/) });
  });

  it('does not start the overwrite when the safety dump cannot be verified', async () => {
    dumpContent = '-- MySQL dump 10.13\nCREATE TABLE `sample`.`items` (`id` int);\nINSERT INTO `items` VALUES (1';
    await expect(backups.restoreRun('run', overwrite, actor)).rejects.toThrow(/Safety dump.*end-of-dump marker/);
    expect(restoreSql).not.toHaveBeenCalled();
    expect(safetyFiles()).toEqual([]);
  });

  it('keeps only the configured number of safety dumps per target', async () => {
    process.env.RESTORE_SAFETY_DUMP_KEEP = '2';
    for (let index = 0; index < 3; index += 1) await backups.restoreRun('run', overwrite, actor);
    expect(safetyFiles()).toHaveLength(2);
    expect(fs.readdirSync(safetyDir()).filter(name => name.endsWith('.json'))).toHaveLength(2);
  });

  it('validates the preflight request contract', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const metadata = { type: 'body' as const, metatype: RestorePreflightDto, data: '' };
    await expect(pipe.transform({ connectionId: 'target', mode: 'overwrite' }, metadata)).resolves.toMatchObject({ mode: 'overwrite' });
    await expect(pipe.transform({ connectionId: 'target', mode: 'replace' }, metadata)).rejects.toThrow();
  });
});
