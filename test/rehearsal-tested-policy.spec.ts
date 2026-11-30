import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/database/database.service';
import { RecoveryService } from '../src/recovery/recovery.service';

describe('only passed rehearsals count as tested', () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let store: DatabaseService;
  let recovery: RecoveryService;

  beforeEach(async () => {
    previousDataDir = process.env.DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-tested-'));
    process.env.DATA_DIR = dataDir;
    store = new DatabaseService();
    await store.onModuleInit();
    const now = store.now();
    const db = store.db;
    db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('source', 'Source', 'mysql', '127.0.0.1', 3306, 'u', store.encrypt(''), 'sample', now);
    db.prepare("INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,connection_purpose,created_at) VALUES (?,?,?,?,?,?,?,?,'recovery',?)").run('recovery', 'Recovery', 'mysql', '127.0.0.2', 3306, 'u', store.encrypt(''), '', now);
    db.prepare('INSERT INTO storage_targets (id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('storage', 'Local', 'local', store.encrypt({ path: dataDir }), now);
    db.prepare('INSERT INTO backup_jobs (id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,created_at) VALUES (?,?,?,?,?,?,?)').run('job', 'Nightly', 'source', 'storage', '0 2 * * *', 'nightly', now);
    db.prepare('INSERT INTO backup_runs (id,job_id,status,started_at,finished_at,filename,storage_target_id,database_connection_id) VALUES (?,?,?,?,?,?,?,?)').run('run', 'job', 'success', now, now, 'nightly.sql', 'storage', 'source');
    db.prepare('INSERT INTO recovery_plans (id,name,job_id,destination_connection_id,created_at) VALUES (?,?,?,?,?)').run('plan', 'Weekly test', 'job', 'recovery', now);
    const storage = { immutabilityStatus: () => ({ providerEnforced: true, configured: true, message: 'Verified' }) };
    recovery = new RecoveryService(store, {} as any, storage as any, {} as any);
  });

  afterEach(() => {
    store.onModuleDestroy();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function recordTest(status: string, error: string | null = null) {
    store.db.prepare('INSERT INTO recovery_tests (id,plan_id,source_run_id,status,started_at,finished_at,error_message) VALUES (?,?,?,?,?,?,?)').run(`test-${status}`, 'plan', 'run', status, store.now(), store.now(), error);
  }
  const codes = () => recovery.policy().items[0].findings.map((finding: any) => finding.code);

  it('clears the untested finding after a passed rehearsal', () => {
    recordTest('passed');
    expect(codes()).not.toContain('untested');
  });

  it('keeps the untested finding after a rehearsal that ended with a warning', () => {
    recordTest('warning', 'Scratch database vaultback_recovery_test_1 could not be dropped');
    const findings = recovery.policy().items[0].findings;
    expect(findings.map((finding: any) => finding.code)).toEqual(expect.arrayContaining(['untested', 'cleanup_warning']));
    expect(findings.find((finding: any) => finding.code === 'untested').detail).toMatch(/warning/i);
    expect(recovery.policy().items[0].risk).toBe('high');
  });
});
