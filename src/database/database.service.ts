import { Injectable, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
import { DataOwner } from './data-owner';
import { hashSessionToken, isHashedSessionId } from '../common/session-token';
import { currentAuditContext } from '../common/audit-context';
import { AUDIT_CHAIN_HEAD_TABLE_SQL, AuditEntry, AuditStore, AuditVerification, appendAuditRow, deriveAuditChainKey, startAuditChain, verifyAuditChain } from './audit-chain';
import { KEYRING_FILE, Keyring, KeyringFile, LEGACY_KEY_FILE, MissingKeyError, backupKeyFiles, collectEncryptedValues, generateKeySecret, keyIdFor, keyIdOf, loadKeyring, parseKeyringFile, writeFileAtomic } from './keyring';

class StatementWrapper {
  constructor(private readonly database: SqliteFile, private readonly sql: string) {}
  get(...params: unknown[]) { return this.database.queryOne(this.sql, params); }
  all(...params: unknown[]) { return this.database.queryAll(this.sql, params); }
  run(...params: unknown[]) { return this.database.execute(this.sql, params); }
}

export class SqliteFile {
  private transactionDepth = 0;
  private opened = false;
  private native!: SqlJsDatabase;
  constructor(private readonly filePath: string) {}
  open(native: SqlJsDatabase) { this.native = native; this.opened = true; }
  prepare(sql: string) { return new StatementWrapper(this, sql); }
  exec(sql: string) { this.transaction(() => { this.native.run(sql); }); }
  queryOne(sql: string, params: unknown[]) { const rows = this.queryAll(sql, params); return rows[0]; }
  queryAll(sql: string, params: unknown[]) {
    const statement = this.native.prepare(sql); statement.bind(params as any); const rows: Record<string, unknown>[] = [];
    try { while (statement.step()) rows.push(statement.getAsObject() as Record<string, unknown>); return rows; }
    finally { statement.free(); }
  }
  execute(sql: string, params: unknown[]) {
    return this.transaction(() => { this.native.run(sql, params as any); return { changes: this.native.getRowsModified() }; });
  }
  transaction<T>(work: () => T): T {
    // Reject native async callbacks before they can schedule writes after an await.
    if (types.isAsyncFunction(work)) throw new Error('SQLite transactions must be synchronous');
    // Each level owns a snapshot so a caught inner failure cannot leak partial writes.
    const before = this.native.export();
    this.transactionDepth++;
    try {
      const value = work();
      if (value && typeof (value as any).then === 'function') throw new Error('SQLite transactions must be synchronous');
      if (this.transactionDepth === 1) this.persist();
      return value;
    } catch (error) {
      this.native.close();
      const Constructor = this.native.constructor as new (bytes: Uint8Array) => SqlJsDatabase;
      this.native = new Constructor(before);
      throw error;
    } finally { this.transactionDepth--; }
  }
  persist() {
    const temporary = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      const mode = fs.existsSync(this.filePath) ? fs.statSync(this.filePath).mode & 0o777 : 0o600;
      fd = fs.openSync(temporary, 'wx', mode);
      fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, Buffer.from(this.native.export())); fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, this.filePath);
      // Rename has committed. Directory sync is best effort (unsupported on Windows);
      // a sync failure must not restore memory to the pre-commit database.
      let directoryFd: number | undefined;
      try { directoryFd = fs.openSync(path.dirname(this.filePath), 'r'); fs.fsyncSync(directoryFd); }
      catch { /* Filesystem does not support directory fsync. */ }
      finally { if (directoryFd !== undefined) { try { fs.closeSync(directoryFd); } catch {} } }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(temporary, { force: true });
    }
  }
  // A copy of the current database with the named tables emptied, for exports that must not carry them.
  exportWithoutRows(tables: string[]) {
    const Constructor = this.native.constructor as new (bytes: Uint8Array) => SqlJsDatabase;
    const copy = new Constructor(this.native.export());
    try {
      for (const table of tables) {
        if (!/^[a-z_]+$/.test(table)) throw new Error('Invalid table name');
        copy.run(`DELETE FROM ${table}`);
      }
      return Buffer.from(copy.export());
    } finally { copy.close(); }
  }
  close(persist = true) { if (this.opened) { if (persist) this.persist(); this.native.close(); this.opened = false; } }
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private releaseOwner?: () => void;
  private readonly beforeCloseHooks: (() => Promise<void>)[] = [];
  registerBeforeClose(hook: () => Promise<void>) { this.beforeCloseHooks.push(hook); }
  private readonly dbFile = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'vaultback.sqlite');
  readonly db = new SqliteFile(this.dbFile);
  readonly dataDir = path.dirname(this.dbFile);
  private encryptionCheck: { status: 'ok' | 'error'; message: string; checkedRecords: number; checkedAt: string } = { status: 'ok', message: 'Encryption integrity has not been checked yet', checkedRecords: 0, checkedAt: '' };

  async onModuleInit() {
    this.releaseOwner = DataOwner.acquire(this.dataDir);
    try {
      fs.mkdirSync(this.dataDir, { recursive: true }); fs.mkdirSync(path.join(this.dataDir, 'tmp'), { recursive: true }); this.applyPendingImport();
      const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
      const native = fs.existsSync(this.dbFile) ? new SQL.Database(new Uint8Array(fs.readFileSync(this.dbFile))) : new SQL.Database();
      this.db.open(native);
      if (fs.existsSync(this.dbFile) && !this.db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'backup_executions')) {
        const backup = `${this.dbFile}.before-executions.bak`;
        if (!fs.existsSync(backup)) fs.copyFileSync(this.dbFile, backup, fs.constants.COPYFILE_EXCL);
      }
      this.db.transaction(() => this.migrate()); this.keyring = loadKeyring(this.dataDir); this.checkEncryptionKey();
      // Start the audit hash chain once; rows written by older versions become the anchored pre-chain segment.
      this.db.transaction(() => startAuditChain(this.auditStore(), this.auditChainKey(), this.now()));
      try { fs.chmodSync(this.dbFile, 0o600); fs.chmodSync(this.dataDir, 0o700); } catch {}

    } catch (error) { this.db.close(false); this.releaseOwner?.(); this.releaseOwner = undefined; throw error; }
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS setup_claims (id INTEGER PRIMARY KEY CHECK (id = 1), claimed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL, last_login_at TEXT);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf_token TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS database_connections (id TEXT PRIMARY KEY, name TEXT NOT NULL, engine TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL, password_enc TEXT NOT NULL, database_name TEXT NOT NULL, database_scope TEXT NOT NULL DEFAULT 'selected', database_names TEXT NOT NULL DEFAULT '[]', ssl INTEGER NOT NULL DEFAULT 0, connection_purpose TEXT NOT NULL DEFAULT 'backup', created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS storage_targets (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, config_enc TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS backup_jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, database_connection_id TEXT NOT NULL REFERENCES database_connections(id) ON DELETE CASCADE, storage_target_id TEXT NOT NULL REFERENCES storage_targets(id) ON DELETE CASCADE, database_scope TEXT NOT NULL DEFAULT 'selected', database_names TEXT NOT NULL DEFAULT '[]', backup_layout TEXT NOT NULL DEFAULT 'single', backup_objects TEXT NOT NULL DEFAULT '{}', insert_mode TEXT NOT NULL DEFAULT 'extended', cron_expression TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC', enabled INTEGER NOT NULL DEFAULT 1, compression TEXT NOT NULL DEFAULT 'gzip', backup_encryption TEXT NOT NULL DEFAULT 'none', retention_count INTEGER NOT NULL DEFAULT 7, retry_count INTEGER NOT NULL DEFAULT 0, retry_delay_seconds INTEGER NOT NULL DEFAULT 300, overlap_policy TEXT NOT NULL DEFAULT 'skip', filename_prefix TEXT NOT NULL, next_run_at TEXT, last_run_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS backup_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES backup_jobs(id) ON DELETE CASCADE, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, filename TEXT, storage_location TEXT, storage_folder TEXT, storage_target_id TEXT, database_connection_id TEXT, database_names TEXT, database_scope TEXT, size_bytes INTEGER, sha256 TEXT, verification_status TEXT, verification_message TEXT, restore_verification_status TEXT, restore_verification_message TEXT, error_message TEXT, attempt INTEGER NOT NULL DEFAULT 1, backup_layout TEXT, backup_objects TEXT, expected_objects TEXT, compression TEXT, backup_encryption TEXT, insert_mode TEXT, connection_engine TEXT, pitr_log_file TEXT, pitr_log_position INTEGER, pitr_coordinate_at TEXT, artifact_sequence INTEGER);
      CREATE TABLE IF NOT EXISTS work_claims (claim_key TEXT PRIMARY KEY, claim_token TEXT NOT NULL, process_id INTEGER NOT NULL, claimed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS verification_reports (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE, kind TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS storage_health (target_id TEXT PRIMARY KEY REFERENCES storage_targets(id) ON DELETE CASCADE, status TEXT NOT NULL, message TEXT NOT NULL, latency_ms INTEGER, checked_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS backup_job_connections (job_id TEXT NOT NULL REFERENCES backup_jobs(id) ON DELETE CASCADE, connection_id TEXT NOT NULL REFERENCES database_connections(id) ON DELETE CASCADE, database_names TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (job_id, connection_id));
      CREATE TABLE IF NOT EXISTS backup_job_storages (job_id TEXT NOT NULL REFERENCES backup_jobs(id) ON DELETE CASCADE, storage_target_id TEXT NOT NULL REFERENCES storage_targets(id) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (job_id, storage_target_id));
      CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, user_id TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recovery_plans (id TEXT PRIMARY KEY, name TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES backup_jobs(id) ON DELETE CASCADE, destination_connection_id TEXT NOT NULL REFERENCES database_connections(id) ON DELETE CASCADE, cron_expression TEXT NOT NULL DEFAULT '0 4 * * 0', timezone TEXT NOT NULL DEFAULT 'UTC', enabled INTEGER NOT NULL DEFAULT 1, test_database_prefix TEXT NOT NULL DEFAULT 'vaultback_recovery_test', last_test_at TEXT, next_test_at TEXT, last_status TEXT, last_message TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recovery_tests (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES recovery_plans(id) ON DELETE CASCADE, source_run_id TEXT REFERENCES backup_runs(id) ON DELETE SET NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, test_database_name TEXT, destination_connection_id TEXT, rpo_seconds INTEGER, rto_seconds INTEGER, objects_expected INTEGER, objects_restored INTEGER, evidence_json TEXT NOT NULL DEFAULT '{}', error_message TEXT);
      CREATE TABLE IF NOT EXISTS artifact_rehearsals (id TEXT PRIMARY KEY, backup_run_id TEXT NOT NULL, recovery_connection_id TEXT NOT NULL, actor_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, evidence_json TEXT NOT NULL DEFAULT '{}', error_message TEXT);
      CREATE TABLE IF NOT EXISTS pitr_sources (connection_id TEXT PRIMARY KEY REFERENCES database_connections(id) ON DELETE CASCADE, storage_target_id TEXT REFERENCES storage_targets(id) ON DELETE SET NULL, enabled INTEGER NOT NULL DEFAULT 0, capture_interval_minutes INTEGER NOT NULL DEFAULT 15, last_scan_at TEXT, last_capture_at TEXT, binlog_status TEXT NOT NULL DEFAULT 'unknown', earliest_binlog_at TEXT, latest_binlog_at TEXT, checkpoint_json TEXT NOT NULL DEFAULT '{}', gap_status TEXT NOT NULL DEFAULT 'unknown', message TEXT NOT NULL DEFAULT 'Not checked', base_job_id TEXT REFERENCES backup_jobs(id) ON DELETE SET NULL, next_capture_at TEXT, last_continuous_at TEXT);
      CREATE TABLE IF NOT EXISTS pitr_artifacts (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES database_connections(id) ON DELETE CASCADE, storage_target_id TEXT NOT NULL REFERENCES storage_targets(id) ON DELETE CASCADE, binlog_name TEXT NOT NULL, storage_location TEXT, storage_folder TEXT NOT NULL, size_bytes INTEGER, sha256 TEXT, captured_at TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', capture_id TEXT, capture_kind TEXT NOT NULL DEFAULT 'manual', log_position INTEGER, log_size INTEGER, UNIQUE(connection_id, storage_target_id, binlog_name, storage_folder));
      CREATE TABLE IF NOT EXISTS pitr_rehearsals (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES database_connections(id) ON DELETE CASCADE, backup_run_id TEXT NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE, recovery_connection_id TEXT NOT NULL REFERENCES database_connections(id) ON DELETE CASCADE, target_time TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'queued', started_at TEXT NOT NULL, finished_at TEXT, evidence_json TEXT NOT NULL DEFAULT '{}', error_message TEXT);
      CREATE TABLE IF NOT EXISTS fleet_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, installation_id TEXT NOT NULL UNIQUE, enrollment_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', last_seen_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_runs_job_started ON backup_runs(job_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_next_run ON backup_jobs(enabled, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_recovery_tests_plan_started ON recovery_tests(plan_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_recovery_plans_next_test ON recovery_plans(enabled, next_test_at);
      CREATE INDEX IF NOT EXISTS idx_pitr_artifacts_connection_captured ON pitr_artifacts(connection_id, captured_at DESC);
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS source_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, concurrency INTEGER NOT NULL DEFAULT 1 CHECK(concurrency BETWEEN 1 AND 8), created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS backup_executions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', scheduled_for TEXT, queued_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, parent_execution_id TEXT, actor_id TEXT, priority INTEGER NOT NULL DEFAULT 0, enqueue_sequence INTEGER, snapshot_json TEXT NOT NULL DEFAULT '{}', cleanup_warnings_json TEXT NOT NULL DEFAULT '[]', missed_count INTEGER NOT NULL DEFAULT 0, missed_from TEXT, missed_to TEXT, UNIQUE(job_id, scheduled_for));
      CREATE TABLE IF NOT EXISTS backup_execution_pairs (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES backup_executions(id), connection_id TEXT NOT NULL, storage_target_id TEXT NOT NULL, fingerprint TEXT NOT NULL, source_group_id TEXT NOT NULL, required INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'queued', wait_reason TEXT, snapshot_json TEXT NOT NULL DEFAULT '{}', next_attempt_at TEXT, started_at TEXT, finished_at TEXT, cleanup_warnings_json TEXT NOT NULL DEFAULT '[]', UNIQUE(execution_id, connection_id, storage_target_id));
      CREATE TABLE IF NOT EXISTS backup_execution_attempts (id TEXT PRIMARY KEY, pair_id TEXT NOT NULL REFERENCES backup_execution_pairs(id), attempt_number INTEGER NOT NULL, status TEXT NOT NULL, backup_run_id TEXT, started_at TEXT, finished_at TEXT, failed_stage TEXT, error_message TEXT, cleanup_warnings_json TEXT NOT NULL DEFAULT '[]', UNIQUE(pair_id, attempt_number));
      CREATE TABLE IF NOT EXISTS execution_events (id TEXT PRIMARY KEY, execution_id TEXT, pair_id TEXT, kind TEXT NOT NULL, actor_id TEXT, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notification_outbox (id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, execution_id TEXT, incident_id TEXT, kind TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, delivered_at TEXT, last_error TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS protection_incidents (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, connection_id TEXT NOT NULL, storage_target_id TEXT NOT NULL, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', opened_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT, evidence_json TEXT NOT NULL DEFAULT '{}');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_protection_open ON protection_incidents(job_id, connection_id, storage_target_id, fingerprint, kind) WHERE status = 'open';
      CREATE INDEX IF NOT EXISTS idx_execution_queue ON backup_executions(status, priority, enqueue_sequence);
      CREATE INDEX IF NOT EXISTS idx_attempt_pair ON backup_execution_attempts(pair_id, attempt_number);
    `);
    const additions: [string, string, string][] = [
      ['storage_health', 'free_bytes', 'INTEGER'],
      ['database_connections', 'source_group_id', 'TEXT'],
      ['backup_job_storages', 'required', 'INTEGER NOT NULL DEFAULT 1 CHECK(required IN (0,1))'],
      ['backup_jobs', 'missed_start_grace_minutes', 'INTEGER NOT NULL DEFAULT 15 CHECK(missed_start_grace_minutes BETWEEN 1 AND 1440)'],
      ['backup_jobs', 'max_verified_age_hours', 'INTEGER NOT NULL DEFAULT 26 CHECK(max_verified_age_hours BETWEEN 1 AND 8760)'],
      ['backup_jobs', 'long_running_warning_minutes', 'INTEGER NOT NULL DEFAULT 120 CHECK(long_running_warning_minutes BETWEEN 1 AND 10080)'],
      ['backup_runs', 'execution_id', 'TEXT'], ['backup_runs', 'attempt_id', 'TEXT'],
      // Archived schedules, connections and storage targets are hidden and inactive but kept so their run history stays reachable.
      ['backup_jobs', 'archived_at', 'TEXT'], ['database_connections', 'archived_at', 'TEXT'], ['storage_targets', 'archived_at', 'TEXT'],
      // Per-account login lockout with exponential backoff.
      ['users', 'failed_login_count', 'INTEGER NOT NULL DEFAULT 0'], ['users', 'last_failed_login_at', 'TEXT'], ['users', 'locked_until', 'TEXT'],
      // TOTP two-factor authentication: secrets encrypted with the application key; the last accepted time step blocks replays.
      ['users', 'mfa_secret_enc', 'TEXT'], ['users', 'mfa_enabled_at', 'TEXT'], ['users', 'mfa_last_step', 'INTEGER'],
      ['users', 'mfa_pending_secret_enc', 'TEXT'], ['users', 'mfa_pending_created_at', 'TEXT'],
      // Tamper-evident audit log: HMAC hash chain plus who, from where and with what outcome. Older rows keep NULL here (pre-chain).
      ['audit_logs', 'sequence', 'INTEGER'], ['audit_logs', 'prev_hash', 'TEXT'], ['audit_logs', 'hash', 'TEXT'],
      ['audit_logs', 'actor_name', 'TEXT'], ['audit_logs', 'ip', 'TEXT'], ['audit_logs', 'outcome', 'TEXT']
    ];
    // Single-use MFA recovery codes, stored as scrypt hashes only.
    this.db.exec('CREATE TABLE IF NOT EXISTS mfa_recovery_codes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_mfa_recovery_codes_user ON mfa_recovery_codes(user_id);');
    // Scoped API tokens for automation: only the SHA-256 of each token is stored, never the token itself.
    this.db.exec('CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL, scope TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_used_at TEXT, last_used_ip TEXT, revoked_at TEXT, revoked_by TEXT, revoked_reason TEXT); CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);');
    for (const [table, column, definition] of additions) {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as any[]).some(row => row.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
    this.db.exec(AUDIT_CHAIN_HEAD_TABLE_SQL);
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_logs_sequence ON audit_logs(sequence) WHERE sequence IS NOT NULL; CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);');
    this.db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(20261031, this.now());
    // Sessions are stored as SHA-256 of the cookie token. Hash any raw token left by an older version;
    // lookups hash the presented cookie, so existing browser sessions keep working.
    const updateSessionId = this.db.prepare('UPDATE sessions SET id = ? WHERE id = ?');
    for (const row of this.db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>) if (!isHashedSessionId(row.id)) updateSessionId.run(hashSessionToken(row.id), row.id);
    this.db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(20261126, this.now());
    try { this.db.exec("ALTER TABLE database_connections ADD COLUMN database_scope TEXT NOT NULL DEFAULT 'selected'"); } catch {}
    try { this.db.exec("ALTER TABLE database_connections ADD COLUMN database_names TEXT NOT NULL DEFAULT '[]'"); } catch {}
    try { this.db.exec("ALTER TABLE database_connections ADD COLUMN connection_purpose TEXT NOT NULL DEFAULT 'backup'"); } catch {}
    try { this.db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN database_scope TEXT NOT NULL DEFAULT 'selected'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN database_names TEXT NOT NULL DEFAULT '[]'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN backup_layout TEXT NOT NULL DEFAULT 'single'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN backup_objects TEXT NOT NULL DEFAULT '{}'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN insert_mode TEXT NOT NULL DEFAULT 'extended'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN backup_encryption TEXT NOT NULL DEFAULT 'none'"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN verification_status TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN verification_message TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN storage_location TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN storage_folder TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN storage_target_id TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN database_connection_id TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN database_names TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN database_scope TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN retry_delay_seconds INTEGER NOT NULL DEFAULT 300"); } catch {}
    try { this.db.exec("ALTER TABLE backup_jobs ADD COLUMN overlap_policy TEXT NOT NULL DEFAULT 'skip'"); } catch {}
    // Consecutive enqueue failures; enqueue_error_at marks the schedule's error state (see ExecutionService.recordEnqueueFailure).
    try { this.db.exec('ALTER TABLE backup_jobs ADD COLUMN enqueue_failure_count INTEGER NOT NULL DEFAULT 0'); } catch {}
    try { this.db.exec('ALTER TABLE backup_jobs ADD COLUMN enqueue_error_at TEXT'); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN restore_verification_status TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN restore_verification_message TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE backup_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1"); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN backup_layout TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN backup_objects TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN expected_objects TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN compression TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN backup_encryption TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN insert_mode TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN connection_engine TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN pitr_log_file TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN pitr_log_position INTEGER'); } catch {}
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN pitr_coordinate_at TEXT'); } catch {}
    // Retention ranks runs by this database sequence, not by filenames or clock time.
    try { this.db.exec('ALTER TABLE backup_runs ADD COLUMN artifact_sequence INTEGER'); } catch {}
    try { this.db.exec("INSERT OR IGNORE INTO backup_job_connections (job_id,connection_id,database_names,position) SELECT id,database_connection_id,database_names,0 FROM backup_jobs WHERE database_connection_id IS NOT NULL"); } catch {}
    try { this.db.exec("INSERT OR IGNORE INTO backup_job_storages (job_id,storage_target_id,position) SELECT id,storage_target_id,0 FROM backup_jobs WHERE storage_target_id IS NOT NULL"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_sources ADD COLUMN storage_target_id TEXT REFERENCES storage_targets(id) ON DELETE SET NULL"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_sources ADD COLUMN capture_interval_minutes INTEGER NOT NULL DEFAULT 15"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_sources ADD COLUMN last_capture_at TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_sources ADD COLUMN base_job_id TEXT REFERENCES backup_jobs(id) ON DELETE SET NULL"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_sources ADD COLUMN next_capture_at TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_sources ADD COLUMN last_continuous_at TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_artifacts ADD COLUMN capture_id TEXT"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_artifacts ADD COLUMN capture_kind TEXT NOT NULL DEFAULT 'manual'"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_artifacts ADD COLUMN log_position INTEGER"); } catch {}
    try { this.db.exec("ALTER TABLE pitr_artifacts ADD COLUMN log_size INTEGER"); } catch {}
    // Protection assessment (every realtime tick and the incident cron) looks up runs and pairs per
    // schedule, connection and storage target. Created after the columns above exist.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_job_conn_target_finished ON backup_runs(job_id, database_connection_id, storage_target_id, finished_at DESC);
      CREATE INDEX IF NOT EXISTS idx_execution_pairs_identity ON backup_execution_pairs(connection_id, storage_target_id, fingerprint);
      CREATE INDEX IF NOT EXISTS idx_executions_job ON backup_executions(job_id);
    `);
  }

  // Credentials are written as v2:<kid>:iv.tag.body under the active key; legacy iv.tag.body values still decrypt.
  encrypt(value: unknown): string { return this.getKeyring().encrypt(value); }
  decrypt<T>(encoded: string): T { return this.getKeyring().decrypt<T>(encoded); }
  encryptionStatus() { return { ...this.encryptionCheck }; }
  assertEncryptionHealthy() {
    if (this.encryptionCheck.status === 'error') throw new ServiceUnavailableException(this.encryptionCheck.message);
  }
  private encryptedValues() { return collectEncryptedValues(sql => this.db.prepare(sql).all() as Record<string, unknown>[]); }
  // Decrypts every stored encrypted value (both formats); the set is small (connections, targets, MFA secrets, settings).
  private checkEncryptionKey() {
    const encryptedValues = this.encryptedValues();
    try {
      for (const row of encryptedValues) this.decrypt(row.value);
      this.encryptionCheck = { status: 'ok', message: encryptedValues.length ? 'Stored encrypted configuration can be decrypted' : 'No encrypted configuration exists yet', checkedRecords: encryptedValues.length, checkedAt: this.now() };
    } catch (error) {
      const missing = error instanceof MissingKeyError ? ` Stored values use key ${error.kid}, which is not configured.` : '';
      this.encryptionCheck = { status: 'error', message: `The encryption key is missing or does not match the stored configuration.${missing} Restore the original APP_ENCRYPTION_KEY, APP_ENCRYPTION_KEYS, data/.encryption-key or data/${KEYRING_FILE} before using saved credentials.`, checkedRecords: encryptedValues.length, checkedAt: this.now() };
    }
  }
  private keyring?: Keyring;
  private getKeyring(): Keyring { if (!this.keyring) this.keyring = loadKeyring(this.dataDir); return this.keyring; }
  /** Every configured key including secrets, for the full export package only. */
  keyringPackage() { return this.getKeyring().toPackage(); }
  activeKeyId() { return this.getKeyring().activeKid; }
  /** Key status without secrets: which key is active, which are retired, and how many stored values use each. */
  encryptionKeyStatus() {
    const ring = this.getKeyring(); const counts = new Map<string, number>(); let legacyFormat = 0;
    for (const row of this.encryptedValues()) { const kid = keyIdOf(row.value); if (kid === null) legacyFormat++; else counts.set(kid, (counts.get(kid) ?? 0) + 1); }
    const lastRotation = this.db.prepare("SELECT created_at as createdAt, actor_name as actorName FROM audit_logs WHERE action = 'encryption.key_rotate' AND (outcome IS NULL OR outcome = 'success') ORDER BY created_at DESC LIMIT 1").get() as any;
    return {
      mode: ring.mode, activeKid: ring.activeKid, legacyKid: ring.legacyKid,
      keys: ring.keys.map(key => ({ kid: key.kid, status: key.status, source: key.source, createdAt: key.createdAt, retiredAt: key.status === 'retired' ? key.retiredAt : null, original: key.kid === ring.legacyKid, records: (counts.get(key.kid) ?? 0) + (key.kid === ring.legacyKid ? legacyFormat : 0) })),
      unknownKeyRecords: [...counts.entries()].filter(([kid]) => !ring.has(kid)).reduce((sum, [, count]) => sum + count, 0),
      legacyFormatRecords: legacyFormat,
      lastRotation: lastRotation ? { at: lastRotation.createdAt, by: lastRotation.actorName ?? null } : null
    };
  }
  /**
   * Rotates the credential key. Order matters, because losing a key loses every credential:
   * 1. every stored value must decrypt now (otherwise nothing changes);
   * 2. the current key files are copied to DATA_DIR/key-backups/;
   * 3. the new keyring (new active key plus every old key, retired) is written atomically and fsynced;
   * 4. one SQLite transaction re-encrypts every value and appends the audit row.
   * A crash after 3 leaves old ciphertext that the retired keys still decrypt. With APP_ENCRYPTION_KEYS
   * the environment owns the keys, so no key is generated: values are re-encrypted to its first key.
   */
  rotateEncryptionKey(actor: { userId: string | null; username?: string | null }) {
    this.assertEncryptionHealthy();
    const previous = this.getKeyring(); const values = this.encryptedValues();
    const plain = values.map(row => ({ row, value: previous.decrypt<unknown>(row.value) }));
    const now = this.now(); const backupDirectory = backupKeyFiles(this.dataDir, new Date(now));
    let next = previous; let generated = false;
    if (previous.mode === 'file') {
      let secret = generateKeySecret(); while (previous.has(keyIdFor(secret))) secret = generateKeySecret();
      const kid = keyIdFor(secret);
      const fileKeys = previous.keys.filter(key => key.source === 'file').map(key => ({ kid: key.kid, secret: key.secret, status: 'retired' as const, createdAt: key.createdAt, retiredAt: key.kid === previous.activeKid ? now : key.retiredAt }));
      const legacyRetiredAt = previous.legacyKid === previous.activeKid ? now : previous.legacyRetiredAt;
      // A previous active key that lives only in APP_ENCRYPTION_KEY is not copied to disk; it must stay configured.
      const file: KeyringFile = { format: 'vaultback-keyring', version: 1, activeKid: kid, legacyKid: previous.legacyKid, legacyRetiredAt, keys: [{ kid, secret, status: 'active', createdAt: now, retiredAt: null }, ...fileKeys] };
      writeFileAtomic(path.join(this.dataDir, KEYRING_FILE), `${JSON.stringify(file, null, 2)}\n`);
      next = loadKeyring(this.dataDir);
      if (next.activeKid !== kid || !previous.keys.every(key => next.has(key.kid))) throw new Error('The new keyring did not load as written; no stored value was changed');
      this.keyring = next; generated = true;
    }
    const counts: Record<string, number> = {};
    this.db.transaction(() => {
      for (const { row, value } of plain) {
        this.db.prepare(`UPDATE ${row.table} SET ${row.column} = ? WHERE ${row.idColumn} = ?`).run(next.encrypt(value), row.id);
        counts[`${row.table}.${row.column}`] = (counts[`${row.table}.${row.column}`] ?? 0) + 1;
      }
      this.appendAudit({ userId: actor.userId, actorName: actor.username ?? undefined, action: 'encryption.key_rotate', entityType: 'encryption_key', entityId: next.activeKid, metadata: { previousActiveKid: previous.activeKid, newActiveKid: next.activeKid, generated, mode: next.mode, reencrypted: plain.length, columns: counts, backupDirectory, retiredKids: next.keys.filter(key => key.status === 'retired').map(key => key.kid) } });
    });
    this.checkEncryptionKey();
    return { ok: true, generated, mode: next.mode, previousActiveKid: previous.activeKid, newActiveKid: next.activeKid, reencrypted: plain.length, backupDirectory, message: generated ? 'A new encryption key is active. Every stored credential was re-encrypted. The previous key is kept as retired so older encrypted backup files stay readable.' : 'Every stored credential was re-encrypted with the first key in APP_ENCRYPTION_KEYS.' };
  }
  /** Key for encrypted backup files: the active key by default, or a named one (null means the original key, for VBENC1 files). */
  backupFileKey(kid?: string | null) {
    const ring = this.getKeyring(); const id = kid === undefined ? ring.activeKid : kid;
    const material = id === null ? ring.legacyMaterial() : ring.material(id);
    return { kid: id, key: crypto.createHmac('sha256', material).update('backup-file-v1').digest() };
  }
  databaseFilePath() { return this.dbFile; }
  private pendingPaths() { return { database: path.join(this.dataDir, 'vaultback.pending.sqlite'), legacyKey: path.join(this.dataDir, `${LEGACY_KEY_FILE}.pending`), keyring: path.join(this.dataDir, `${KEYRING_FILE}.pending`) }; }
  /** Stages an imported database with its keys; applyPendingImport() swaps them in on the next start. */
  stageImportedDatabase(database: Buffer, keys: { legacySecret: string | null; keyring: KeyringFile | null }) {
    const pending = this.pendingPaths();
    fs.rmSync(pending.legacyKey, { force: true }); fs.rmSync(pending.keyring, { force: true });
    if (keys.legacySecret) fs.writeFileSync(pending.legacyKey, keys.legacySecret, { encoding: 'utf8', mode: 0o600 });
    if (keys.keyring) writeFileAtomic(pending.keyring, `${JSON.stringify(keys.keyring, null, 2)}\n`);
    fs.writeFileSync(pending.database, database, { mode: 0o600 });
  }
  // The current key files are backed up before they are replaced, so an import can never destroy the only copy of a key.
  private applyPendingImport() {
    const pending = this.pendingPaths(); const hasKeys = fs.existsSync(pending.legacyKey) || fs.existsSync(pending.keyring);
    if (!fs.existsSync(pending.database) || !hasKeys) return;
    if (fs.existsSync(path.join(this.dataDir, LEGACY_KEY_FILE)) || fs.existsSync(path.join(this.dataDir, KEYRING_FILE))) backupKeyFiles(this.dataDir);
    if (fs.existsSync(pending.keyring)) { parseKeyringFile(fs.readFileSync(pending.keyring, 'utf8')); fs.copyFileSync(pending.keyring, path.join(this.dataDir, KEYRING_FILE)); }
    else fs.rmSync(path.join(this.dataDir, KEYRING_FILE), { force: true });
    if (fs.existsSync(pending.legacyKey)) fs.copyFileSync(pending.legacyKey, path.join(this.dataDir, LEGACY_KEY_FILE));
    else fs.rmSync(path.join(this.dataDir, LEGACY_KEY_FILE), { force: true });
    fs.copyFileSync(pending.database, this.dbFile);
    fs.rmSync(pending.database, { force: true }); fs.rmSync(pending.legacyKey, { force: true }); fs.rmSync(pending.keyring, { force: true });
  }
  // The audit chain key is HKDF-derived under its own label, separate from deriveKey() and the credential key.
  // It is fixed when the chain starts and stored encrypted (setting audit_chain_key), so key rotation re-encrypts it
  // like any credential while the chain itself keeps verifying.
  private auditKey?: Buffer;
  private auditChainKey() { if (!this.auditKey) this.auditKey = this.resolveAuditChainKey(); return this.auditKey; }
  private resolveAuditChainKey(): Buffer {
    const ring = this.getKeyring();
    const stored = this.db.prepare("SELECT value FROM app_settings WHERE key = 'audit_chain_key'").get() as any;
    if (stored?.value) { try { const key = Buffer.from(this.decrypt<string>(stored.value), 'base64url'); if (key.length === 32) return key; } catch {} }
    // First start with versioned keys: the existing chain was keyed from the original key. Pick the configured key
    // whose derivation verifies the chain, and store it so later rotations do not change it.
    const kids = [...new Set([ring.legacyKid, ring.activeKid, ...ring.keys.map(key => key.kid)].filter((kid): kid is string => !!kid && ring.has(kid)))];
    const candidates = kids.map(kid => deriveAuditChainKey(ring.material(kid)));
    const chosen = candidates.find(key => verifyAuditChain(this.auditStore(), key, this.now()).status === 'intact') ?? candidates[0];
    if (!stored && this.encryptionCheck.status === 'ok') this.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('audit_chain_key', this.encrypt(chosen.toString('base64url')));
    return chosen;
  }
  private auditStore(): AuditStore { return { all: (sql, params = []) => this.db.prepare(sql).all(...params) as any[], run: (sql, params = []) => { this.db.prepare(sql).run(...params); } }; }
  /** The single audit writer: every audit row goes through here so the hash chain stays unbroken. */
  appendAudit(entry: AuditEntry) {
    const context = currentAuditContext();
    const ip = entry.ip ?? context?.ip ?? null;
    return this.db.transaction(() => {
      const store = this.auditStore();
      const actorName = entry.actorName ?? (entry.userId ? (store.all('SELECT username FROM users WHERE id = ?', [entry.userId])[0]?.username ?? null) : null);
      const row = appendAuditRow(store, this.auditChainKey(), { ...entry, ip, actorName }, this.now());
      if (context) { context.explicitRows++; if (row.outcome === 'failure') context.explicitFailure = true; }
      return row;
    });
  }
  verifyAuditChain(): AuditVerification { return verifyAuditChain(this.auditStore(), this.auditChainKey(), this.now()); }
  /** HMAC-derived subkey of the active key. Use backupFileKey() for backup files, which must name their key. */
  deriveKey(purpose: string) { return crypto.createHmac('sha256', this.getKeyring().material(this.getKeyring().activeKid)).update(purpose).digest(); }
  now() { return new Date().toISOString(); }
  onModuleDestroy(): void | Promise<void> {
    const close = () => { this.db.close(); this.releaseOwner?.(); this.releaseOwner = undefined; };
    if (!this.beforeCloseHooks.length) { close(); return; }
    return (async () => { for (const hook of this.beforeCloseHooks) await hook(); close(); })();
  }
}
