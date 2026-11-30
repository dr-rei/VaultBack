/**
 * Seeds a disposable DATA_DIR (one database connection, one local storage target, one schedule and
 * one completed backup run with a real artifact) through the compiled services, then starts the
 * built app on it. No administrator is seeded: the smoke test creates the first one in the browser.
 *
 * Optional VB_E2E_DB_ENGINE/HOST/PORT/USER/PASSWORD point the seeded connection at a real server,
 * so the schedule form can list databases and save. Without them the connection points at a closed
 * port and the test checks the form's error path instead.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(__dirname, '..', '..');

export default async function globalSetup() {
  const main = path.join(root, 'dist', 'main.js');
  if (!fs.existsSync(main)) throw new Error('dist/main.js is missing: run `npm run build` before `npm run test:e2e`.');
  const port = String(process.env.VB_E2E_PORT || 3411);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-e2e-'));
  await seed(dataDir);

  const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: dataDir, PORT: port, HTTP_PORT: port, HOST: '127.0.0.1', APP_PROTOCOL: 'http', APP_ENCRYPTION_KEY: '', APP_ENCRYPTION_KEYS: '', SWAGGER_ENABLED: 'false' };
  const server = spawn(process.execPath, [main], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  server.stdout?.on('data', chunk => { output = (output + chunk).slice(-20_000); });
  server.stderr?.on('data', chunk => { output = (output + chunk).slice(-20_000); });
  let exited = false;
  server.on('exit', () => { exited = true; });

  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited) throw new Error(`The app exited during startup:\n${output}`);
    try { const response = await fetch(`http://127.0.0.1:${port}/api/health`); if (response.ok) break; } catch {}
    if (Date.now() > deadline) { server.kill(); throw new Error(`The app did not answer /api/health within 60 s:\n${output}`); }
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  return async () => {
    if (!exited) {
      server.kill();
      await new Promise(resolve => { const timer = setTimeout(resolve, 10_000); server.once('exit', () => { clearTimeout(timer); resolve(undefined); }); });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
}

async function seed(dataDir: string) {
  const previous = { DATA_DIR: process.env.DATA_DIR, APP_ENCRYPTION_KEY: process.env.APP_ENCRYPTION_KEY, APP_ENCRYPTION_KEYS: process.env.APP_ENCRYPTION_KEYS };
  // The same key source as the server below: a generated key file inside the disposable DATA_DIR.
  Object.assign(process.env, { DATA_DIR: dataDir, APP_ENCRYPTION_KEY: '', APP_ENCRYPTION_KEYS: '' });
  try {
    const { DatabaseService } = require(path.join(root, 'dist', 'database', 'database.service.js'));
    const { BackupService } = require(path.join(root, 'dist', 'backup', 'backup.service.js'));
    const { StorageService } = require(path.join(root, 'dist', 'storage', 'storage.service.js'));
    const store = new DatabaseService();
    await store.onModuleInit();
    const storage = new StorageService(store, { publish: () => undefined });
    const backups = new BackupService(store, storage, {} as any, {} as any);

    const engine = process.env.VB_E2E_DB_ENGINE === 'mariadb' ? 'mariadb' : 'mysql';
    const connection = backups.saveConnection({ name: 'Smoke source', engine, host: process.env.VB_E2E_DB_HOST || '127.0.0.1', port: Number(process.env.VB_E2E_DB_PORT || 9), username: process.env.VB_E2E_DB_USER || 'smoke', password: process.env.VB_E2E_DB_PASSWORD || '' });
    const storageDir = path.join(dataDir, 'backups', 'smoke');
    fs.mkdirSync(storageDir, { recursive: true });
    const target = storage.save({ name: 'Smoke local storage', type: 'local', config: { path: storageDir } });
    const job = backups.saveJobV2({ name: 'Smoke nightly', connectionIds: [connection.id], storageTargetIds: [target.id], databaseScope: 'selected', databaseSelections: [{ connectionId: connection.id, databases: ['smoke_app'] }], cronExpression: '0 2 * * *', compression: 'none' });

    const content = Buffer.from('-- MySQL dump\nCREATE TABLE `items` (`id` int);\n-- Dump completed\n');
    const filename = 'smoke-nightly-seed.sql';
    fs.writeFileSync(path.join(storageDir, filename), content);
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO backup_runs (id,job_id,status,started_at,finished_at,filename,storage_target_id,storage_location,database_connection_id,database_names,database_scope,backup_layout,backup_objects,expected_objects,compression,backup_encryption,insert_mode,connection_engine,size_bytes,sha256,verification_status,verification_message)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(crypto.randomUUID(), job.id, 'success', now, now, filename, target.id, path.join(storageDir, filename), connection.id, '["smoke_app"]', 'selected', 'single', '{}', '{"smoke_app":["items"]}', 'none', 'none', 'extended', engine, content.length, crypto.createHash('sha256').update(content).digest('hex'), 'passed', 'Seeded for the browser smoke test');
    store.onModuleDestroy();
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
