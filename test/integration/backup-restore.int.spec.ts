/**
 * End-to-end backup, verify, restore and PITR checks against a real MySQL or MariaDB server.
 *
 * Not part of `npm test`. Run with `npm run test:integration` after setting, per engine:
 *   VB_IT_MYSQL_HOST, VB_IT_MYSQL_PORT, VB_IT_MYSQL_USER, VB_IT_MYSQL_PASSWORD
 *   VB_IT_MARIADB_HOST, VB_IT_MARIADB_PORT, VB_IT_MARIADB_USER, VB_IT_MARIADB_PASSWORD
 * Optional VB_IT_<ENGINE>_ALIAS_PORT: a second port that reaches the same server. The overwrite
 * restore needs a destination that VaultBack does not treat as the source server, so it is skipped
 * without it. The user needs global privileges (CREATE, DROP, SELECT, INSERT, RELOAD,
 * REPLICATION CLIENT, REPLICATION SLAVE). Every database the suite creates starts with `vbit_`.
 *
 * The client tools are resolved from `tools/` exactly as in production (see scripts/setup-ci-tools.sh).
 * VB_IT_STRICT=true (set in CI) fails instead of skipping when no server, no alias port or no binary
 * logging is available, so a misconfigured job cannot pass without exercising restore and PITR.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import mysql from 'mysql2/promise';

type Engine = 'mysql' | 'mariadb';
type ServerConfig = { engine: Engine; host: string; port: number; user: string; password: string; aliasPort: number | null };

function serverConfig(engine: Engine): ServerConfig | null {
  const prefix = `VB_IT_${engine.toUpperCase()}_`;
  const host = String(process.env[`${prefix}HOST`] || '').trim();
  if (!host) return null;
  const aliasPort = Number(process.env[`${prefix}ALIAS_PORT`] || 0);
  return { engine, host, port: Number(process.env[`${prefix}PORT`] || 3306), user: String(process.env[`${prefix}USER`] || 'root'), password: String(process.env[`${prefix}PASSWORD`] || ''), aliasPort: aliasPort > 0 ? aliasPort : null };
}

const servers = (['mysql', 'mariadb'] as Engine[]).map(serverConfig).filter((item): item is ServerConfig => Boolean(item));
const ROWS = 400;

const strict = ['true', '1', 'yes'].includes(String(process.env.VB_IT_STRICT || '').trim().toLowerCase());

if (!servers.length && strict) {
  it('needs VB_IT_MYSQL_HOST or VB_IT_MARIADB_HOST (VB_IT_STRICT is set)', () => { throw new Error('VB_IT_STRICT is set but no integration server is configured'); });
} else if (!servers.length) {
  // Jest needs at least one test per file; this records why nothing ran.
  it.skip('needs VB_IT_MYSQL_HOST or VB_IT_MARIADB_HOST to run against a real server', () => undefined);
}

for (const server of servers) describe(`${server.engine} end to end`, () => {
  jest.setTimeout(300_000);
  const suffix = crypto.randomBytes(4).toString('hex');
  const source = `vbit_src_${suffix}`;
  const copy = `vbit_copy_${suffix}`;
  const previousEnv: Record<string, string | undefined> = {};
  let dataDir: string;
  let app: INestApplicationContext;
  let backups: any;
  let storage: any;
  let store: any;
  let admin: { userId: string };
  let sourceConnectionId: string;
  let storageTargetId: string;
  let runId: string;
  let backupFingerprint: Fingerprint;

  const sql = () => mysql.createConnection({ host: server.host, port: server.port, user: server.user, password: server.password, multipleStatements: true });
  async function query<T = any>(statement: string, values: unknown[] = []): Promise<T[]> {
    const client = await sql();
    try { const [rows] = await client.query(statement, values); return rows as T[]; } finally { await client.end(); }
  }

  beforeAll(async () => {
    for (const key of ['DATA_DIR', 'APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEYS', 'ALLOW_ANY_LOCAL_PATH', 'NOTIFICATIONS_ENABLED']) previousEnv[key] = process.env[key];
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `vaultback-it-${server.engine}-`));
    // Set before the config module loads `.env`, which never overwrites variables that are already set.
    process.env.DATA_DIR = dataDir;
    process.env.APP_ENCRYPTION_KEY = '';
    process.env.APP_ENCRYPTION_KEYS = '';
    process.env.ALLOW_ANY_LOCAL_PATH = 'false';

    await query(`DROP DATABASE IF EXISTS \`${source}\`; DROP DATABASE IF EXISTS \`${copy}\`; CREATE DATABASE \`${source}\`;`);
    await query(`CREATE TABLE \`${source}\`.items (id INT PRIMARY KEY, name VARCHAR(80) NOT NULL, amount DECIMAL(12,2) NOT NULL, payload VARBINARY(64) NULL, created_at DATETIME NOT NULL) ENGINE=InnoDB;
      CREATE TABLE \`${source}\`.tags (item_id INT NOT NULL, tag VARCHAR(40) NOT NULL, PRIMARY KEY (item_id, tag)) ENGINE=InnoDB;
      CREATE VIEW \`${source}\`.expensive AS SELECT id, amount FROM \`${source}\`.items WHERE amount > 500;`);
    const items = Array.from({ length: ROWS }, (_, index) => [index + 1, `item ${index + 1} 'quoted' é`, ((index * 37) % 1000) + 0.25, crypto.createHash('sha256').update(String(index)).digest(), new Date(Date.UTC(2026, 0, 1, 0, index % 60))]);
    await query(`INSERT INTO \`${source}\`.items (id,name,amount,payload,created_at) VALUES ?`, [items]);
    await query(`INSERT INTO \`${source}\`.tags (item_id,tag) VALUES ?`, [items.filter((_, index) => index % 3 === 0).map(item => [item[0], 'third'])]);

    jest.resetModules();
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../../src/app.module');
    const { BackupService } = await import('../../src/backup/backup.service');
    const { StorageService } = await import('../../src/storage/storage.service');
    const { DatabaseService } = await import('../../src/database/database.service');
    app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
    backups = app.get(BackupService);
    storage = app.get(StorageService);
    store = app.get(DatabaseService);
    admin = { userId: 'it-admin' };
    store.db.prepare('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run(admin.userId, 'it-admin', 'not-a-login', 'admin', store.now());

    sourceConnectionId = backups.saveConnection({ name: `IT ${server.engine} source`, engine: server.engine, host: server.host, port: server.port, username: server.user, password: server.password }).id;
    const storageDir = path.join(dataDir, 'backups', 'integration');
    fs.mkdirSync(storageDir, { recursive: true });
    storageTargetId = storage.save({ name: 'IT local storage', type: 'local', config: { path: storageDir } }).id;
  });

  afterAll(async () => {
    try { await query(`DROP DATABASE IF EXISTS \`${source}\`; DROP DATABASE IF EXISTS \`${copy}\`;`); } catch {}
    try { await app?.close(); } catch {}
    for (const [key, value] of Object.entries(previousEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('connects through the service and lists the source database', async () => {
    await expect(backups.testConnection({ host: server.host, port: server.port, username: server.user, password: server.password })).resolves.toMatchObject({ ok: true });
    expect(backups.dependencyStatus()).toBeDefined();
  });

  it('runs a scheduled backup with the portable dump client and verifies the artifact', async () => {
    backupFingerprint = await fingerprint(query, source);
    const job = backups.saveJobV2({ name: `IT ${server.engine} schedule`, connectionIds: [sourceConnectionId], storageTargetIds: [storageTargetId], databaseScope: 'selected', databaseSelections: [{ connectionId: sourceConnectionId, databases: [source] }], cronExpression: '0 3 * * *', compression: 'gzip' });
    const result = await backups.runNow(job.id, admin);
    expect(result).toMatchObject({ ok: true });
    runId = result.runId;
    const run = store.db.prepare('SELECT status,filename,size_bytes as sizeBytes,sha256,verification_status as verificationStatus,expected_objects as expectedObjects,pitr_log_file as pitrLogFile FROM backup_runs WHERE id=?').get(runId);
    expect(run).toMatchObject({ status: 'success', verificationStatus: 'passed' });
    expect(run.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(run.sizeBytes).toBeGreaterThan(0);
    expect(JSON.parse(run.expectedObjects)[source]).toEqual(expect.arrayContaining(['items', 'tags', 'expensive']));
    const artifact = findFile(path.join(dataDir, 'backups', 'integration'), run.filename);
    expect(artifact).toBeTruthy();
    expect(crypto.createHash('sha256').update(fs.readFileSync(artifact!)).digest('hex')).toBe(run.sha256);
  });

  it('passes the restore preflight for a new database name', async () => {
    const preflight = await backups.preflightRestore(runId, { connectionId: sourceConnectionId, mode: 'new', databaseName: copy });
    const failed = preflight.checks.filter((check: any) => check.status === 'fail');
    expect(failed).toEqual([]);
  });

  it('restores as a new database with identical row counts and checksums', async () => {
    const result = await backups.restoreRun(runId, { connectionId: sourceConnectionId, mode: 'new', databaseName: copy }, admin);
    expect(result).toMatchObject({ ok: true, mode: 'new', database: copy });
    expect(result.verification).toMatchObject({ status: 'passed' });
    expect(await fingerprint(query, copy)).toEqual(backupFingerprint);
    const views = await query(`SELECT TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA=?`, [copy]);
    expect(views.map(view => view.name)).toEqual(['expensive']);
  });

  it('refuses a new-name restore onto an existing database', async () => {
    await expect(backups.restoreRun(runId, { connectionId: sourceConnectionId, mode: 'new', databaseName: copy }, admin)).rejects.toThrow(/already exists/);
    expect(await fingerprint(query, copy)).toEqual(backupFingerprint);
  });

  (server.aliasPort || strict ? it : it.skip)('overwrites a changed database after a verified safety dump, then matches the backup again', async () => {
    if (!server.aliasPort) throw new Error(`VB_IT_STRICT is set but VB_IT_${server.engine.toUpperCase()}_ALIAS_PORT is not`);
    const aliasId = backups.saveConnection({ name: `IT ${server.engine} restore destination`, engine: server.engine, host: server.host, port: server.aliasPort, username: server.user, password: server.password }).id;
    await query(`DELETE FROM \`${source}\`.items WHERE id > 300; UPDATE \`${source}\`.items SET amount = 1 WHERE id <= 10; INSERT INTO \`${source}\`.tags VALUES (2, 'changed');`);
    const changed = await fingerprint(query, source);
    expect(changed).not.toEqual(backupFingerprint);

    await expect(backups.restoreRun(runId, { connectionId: aliasId, mode: 'overwrite', confirmDatabaseName: 'wrong' }, admin)).rejects.toThrow(/Type the target database name/);
    const result = await backups.restoreRun(runId, { connectionId: aliasId, mode: 'overwrite', confirmDatabaseName: source }, admin);
    expect(result).toMatchObject({ ok: true, mode: 'overwrite' });
    expect(await fingerprint(query, source)).toEqual(backupFingerprint);

    expect(result.safetyDump).toMatchObject({ databases: [source] });
    const dumpPath = String(result.safetyDump.path);
    expect(fs.existsSync(dumpPath)).toBe(true);
    expect(crypto.createHash('sha256').update(fs.readFileSync(dumpPath)).digest('hex')).toBe(result.safetyDump.sha256);
    const reports = store.db.prepare("SELECT status FROM verification_reports WHERE run_id=? AND kind='safety_dump'").all(runId);
    expect(reports).toEqual([{ status: 'passed' }]);
  });

  it('refuses to overwrite the source server', async () => {
    await expect(backups.restoreRun(runId, { connectionId: sourceConnectionId, mode: 'overwrite', confirmDatabaseName: source }, admin)).rejects.toThrow(/source database/);
  });

  it('inspects binary logging and captures raw binlogs with checksums when the server has them', async () => {
    const inspection = await backups.inspectPitr(sourceConnectionId);
    if (!inspection.binaryLogging) {
      // Recorded, not hidden: the CI servers start with binary logging, so this branch means a misconfigured run.
      if (strict) throw new Error(`${server.engine}: binary logging is disabled but VB_IT_STRICT requires PITR capture to run`);
      expect(inspection).toMatchObject({ status: 'disabled' });
      console.warn(`[integration] ${server.engine}: binary logging is disabled; PITR capture was not exercised.`);
      return;
    }
    expect(inspection).toMatchObject({ status: 'ready', binlogFormat: expect.any(String) });
    expect(inspection.logCount).toBeGreaterThan(0);
    await query(`INSERT INTO \`${source}\`.tags VALUES (3, 'after-backup')`);
    const capture = await backups.capturePitr(sourceConnectionId, storageTargetId);
    expect(capture).toMatchObject({ ok: true, status: 'manual_capture' });
    expect(capture.captured).toBeGreaterThan(0);
    const latest = capture.artifacts.find((item: any) => item.binlogName === inspection.latestLog) || capture.artifacts.at(-1);
    const file = findFile(path.join(dataDir, 'backups', 'integration'), latest.binlogName);
    expect(file).toBeTruthy();
    const bytes = fs.readFileSync(file!);
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(latest.sha256);
    // Every MySQL and MariaDB binary log starts with the magic bytes 0xfe 'bin'.
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0xfe, 0x62, 0x69, 0x6e]));
    const rows = store.db.prepare("SELECT status FROM pitr_artifacts WHERE capture_id=?").all(capture.captureId);
    expect(rows.every((row: any) => row.status === 'captured')).toBe(true);
  });
});

type Fingerprint = Record<string, { rows: number; checksum: string }>;

/** Row count and an order-independent content checksum per table; equal values mean equal data. */
async function fingerprint(query: (statement: string, values?: unknown[]) => Promise<any[]>, database: string): Promise<Fingerprint> {
  const db = `\`${database}\``;
  const [items] = await query(`SELECT COUNT(*) AS n, COALESCE(SUM(CRC32(CONCAT_WS('|', id, name, amount, HEX(payload), created_at))), 0) AS c FROM ${db}.items`);
  const [tags] = await query(`SELECT COUNT(*) AS n, COALESCE(SUM(CRC32(CONCAT_WS('|', item_id, tag))), 0) AS c FROM ${db}.tags`);
  return { items: { rows: Number(items.n), checksum: String(items.c) }, tags: { rows: Number(tags.n), checksum: String(tags.c) } };
}

function findFile(root: string, name: string): string | null {
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) { const found = findFile(full, name); if (found) return found; }
  }
  return null;
}
