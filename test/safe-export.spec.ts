import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';

// The safe configuration export is a readable reference: it must never carry a secret column, a
// secret value or its ciphertext, and its copy must not promise an import path that does not exist.
describe('safe configuration export', () => {
  const saved: Record<string, string | undefined> = {};
  const envNames = ['DATA_DIR', 'APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEYS'];
  let directory = '';
  let store: DatabaseService;

  beforeEach(async () => {
    for (const name of envNames) saved[name] = process.env[name];
    delete process.env.APP_ENCRYPTION_KEY; delete process.env.APP_ENCRYPTION_KEYS;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-safe-export-'));
    process.env.DATA_DIR = directory;
    store = new DatabaseService();
    await store.onModuleInit();
  });
  afterEach(() => {
    try { store.onModuleDestroy(); } catch {}
    for (const name of envNames) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('exports no secret columns, values or ciphertext', () => {
    const now = store.now();
    const passwordEnc = store.encrypt('db-password-secret');
    const configEnc = store.encrypt(JSON.stringify({ accessKeyId: 'AKIA-secret-id', secretAccessKey: 'storage-secret-key', bucket: 'b' }));
    store.db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c1', 'Source', 'mysql', '127.0.0.1', 3306, 'backup', passwordEnc, 'app', now);
    store.db.prepare('INSERT INTO storage_targets (id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s1', 'Offsite', 's3', configEnc, now);
    store.db.prepare('INSERT INTO backup_jobs (id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,created_at) VALUES (?,?,?,?,?,?,?)').run('j1', 'Nightly', 'c1', 's1', '0 2 * * *', 'nightly', now);

    const exported: any = new SystemService(store, { publish: jest.fn() } as any).exportSafeConfig();
    expect(exported.connections).toHaveLength(1);
    expect(exported.storage).toHaveLength(1);
    expect(exported.jobs).toHaveLength(1);

    const keys = [...exported.connections, ...exported.storage, ...exported.jobs].flatMap((row: Record<string, unknown>) => Object.keys(row));
    expect(keys.filter(key => /enc$|_enc|password|secret|token|config|key/i.test(key))).toEqual([]);
    expect(Object.keys(exported).sort()).toEqual(['connections', 'exportedAt', 'jobs', 'storage', 'warning']);

    const text = JSON.stringify(exported);
    for (const secret of ['db-password-secret', 'AKIA-secret-id', 'storage-secret-key', passwordEnc, configEnc]) expect(text).not.toContain(secret);
  });

  it('describes the file as a reference that cannot be imported', () => {
    const exported: any = new SystemService(store, { publish: jest.fn() } as any).exportSafeConfig();
    expect(exported.warning).toMatch(/cannot import/i);
    expect(exported.warning).not.toMatch(/after importing/i);
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    expect(html).not.toMatch(/after importing it manually/i);
    expect(html).toMatch(/VaultBack cannot import it/);
  });
});
