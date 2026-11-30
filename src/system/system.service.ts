import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import initSqlJs from 'sql.js';
import { configuredEnvValue, environmentName, isProductionEnvironment, rateLimitPerMinute, RuntimeEnvironment } from '../common/app-config';
import { importBodyLimitBytes } from '../common/import-body-limit';
import { DatabaseService } from '../database/database.service';
import { appendAuditRow, AuditRow, auditRowsToCsv, AUDIT_ROW_COLUMNS, deriveAuditChainKey, sqlJsAuditStore } from '../database/audit-chain';
import { collectEncryptedValues, Keyring, KeyringFile, KEY_SECRET_PATTERN, keyIdFor, parseKeyringFile } from '../database/keyring';
import { currentAuditContext } from '../common/audit-context';
import { RealtimeService } from './realtime.service';
import { redactAlertText } from './alert-redaction';
import { buildNotificationRequest, deliverNotificationRequest, isNotificationProvider, NotificationDeliveryError, NotificationProvider, NOTIFICATION_PROVIDERS, parseRecipients, SMTP_SECURITY_MODES } from './notification-adapters';
import { privateNotificationTargetsAllowed, validateWebhookDestination } from './notification-url-guard';
import { NotificationKind, recordNotification, uniqueNotificationId } from './notification-record';
import { acquireUpdateLock, allowedArtifactHosts, isAllowedArtifactUrl, loadUpdatePublicKey, minimalUpdateEnvironment, releaseUpdateLock, updateLockHeld, UPDATE_KEY_MISSING_MESSAGE, verifyManifestSignature } from './update-security';

// Typed by the primary administrator, and checked on the server, before a full import replaces the configuration.
export const FULL_IMPORT_CONFIRMATION = 'REPLACE CONFIGURATION';
// Typed by the primary administrator before the credential encryption key is rotated.
export const KEY_ROTATION_CONFIRMATION = 'ROTATE ENCRYPTION KEY';
export const FULL_EXPORT_MIN_PASSWORD = 16;
// Version 3 packages: scrypt N=2^17, r=8, p=1 (128 MiB). Version 1 and 2 packages used N=2^14.
const FULL_EXPORT_KDF = { N: 2 ** 17, r: 8, p: 1 };
const LEGACY_EXPORT_KDF = { N: 16384, r: 8, p: 1 };
export type NotificationEvent = 'backup_recovered' | 'backup_missed_start' | 'backup_long_running' | 'backup_success' | 'backup_failed' | 'backup_stale' | 'storage_failed' | 'capacity_warning' | 'restore_success' | 'restore_failed' | 'rehearsal_failed' | 'pitr_gap';

type ReleaseArtifact = { url: string; sha256: string; bytes?: number };
type ReleaseSummary = { version: string; releaseNotesUrl?: string; publishedAt?: string };
type NormalizedReleaseSummary = { version: string; releaseNotesUrl: string; publishedAt: string };
type ReleaseManifest = { version: string; channel?: string; releaseNotesUrl?: string; publishedAt?: string; releases?: ReleaseSummary[]; artifacts: Record<string, ReleaseArtifact> };

@Injectable()
export class SystemService {
  private readonly logger = new Logger(SystemService.name);
  private readonly apiUsage = new Map<string, { windowStart: number; count: number; lastSeen: number }>();
  constructor(private readonly store: DatabaseService, private readonly realtime: RealtimeService) {}

  private configuredRateLimit() {
    return rateLimitPerMinute();
  }

  environmentSettings() {
    const currentEnvironment = environmentName();
    const configuredEnvironment = String(configuredEnvValue('NODE_ENV') || currentEnvironment).toLowerCase() === 'production' ? 'production' : 'development';
    return {
      currentEnvironment,
      configuredEnvironment,
      pendingRestart: currentEnvironment !== configuredEnvironment,
      productionProtections: configuredEnvironment === 'production',
      requiresRestart: true
    };
  }

  saveEnvironment(value: unknown) {
    const environment = String(value || '').trim().toLowerCase() as RuntimeEnvironment;
    if (environment !== 'development' && environment !== 'production') throw new BadRequestException('Environment must be development or production');
    if (environment === 'production' && !configuredEnvValue('APP_DOMAIN')) throw new BadRequestException('Configure APP_DOMAIN before enabling production mode');
    const envPath = path.resolve(process.cwd(), '.env');
    try {
      const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      const lines = existing.split(/\r?\n/);
      const keyPattern = /^\s*#?\s*NODE_ENV\s*=/;
      let replaced = false;
      const nextLines = lines.map(line => {
        if (!keyPattern.test(line)) return line;
        if (replaced) return '';
        replaced = true;
        return `NODE_ENV=${environment}`;
      });
      if (!replaced) {
        while (nextLines.length && nextLines[nextLines.length - 1] === '') nextLines.pop();
        if (nextLines.length) nextLines.push('');
        nextLines.push(`NODE_ENV=${environment}`);
      }
      const temporary = `${envPath}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${nextLines.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
      fs.renameSync(temporary, envPath);
      try { fs.chmodSync(envPath, 0o600); } catch {}
    } catch (error: any) {
      throw new BadRequestException(`Could not save .env: ${String(error?.message || error).slice(0, 180)}`);
    }
    return { ...this.environmentSettings(), message: `Environment saved as ${environment}. Restart VaultBack to apply it.` };
  }

  private readSetting<T>(key: string, fallback: T): T {
    const row = this.store.db.prepare('SELECT value FROM app_settings WHERE key=?').get(key) as { value?: string } | undefined;
    if (!row?.value) return fallback;
    try { return this.store.decrypt<T>(row.value); } catch { return fallback; }
  }

  private writeSetting(key: string, value: unknown) {
    this.store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, this.store.encrypt(value));
  }

  getNotificationSettings() {
    const config = this.readSetting<any>('notification_settings', {});
    const provider = String(config.provider || 'discord');
    const smtp = config.smtp || {};
    // backup_retry was a hidden preference that no event ever used; it is dropped from stored settings.
    const { backup_retry: _removed, ...storedEvents } = config.events || {};
    const configured = provider === 'telegram' ? Boolean(config.botToken && config.chatId) : provider === 'email' ? Boolean(smtp.host && smtp.from && smtp.to) : Boolean(config.webhookUrl);
    const warnings = provider === 'email' && smtp.security === 'none' ? ['SMTP without TLS sends alert text in plain text. Use implicit TLS or STARTTLS unless the relay is on a trusted network.'] : [];
    return {
      enabled: Boolean(config.enabled), provider, providers: [...NOTIFICATION_PROVIDERS], webhookConfigured: configured,
      webhookTokenConfigured: Boolean(config.webhookToken), botTokenConfigured: Boolean(config.botToken), chatId: String(config.chatId || ''),
      smtp: { host: String(smtp.host || ''), port: Number(smtp.port) || null, security: smtp.security || 'starttls', username: String(smtp.username || ''), from: String(smtp.from || ''), to: String(smtp.to || ''), passwordConfigured: Boolean(smtp.password) },
      privateTargetsAllowed: privateNotificationTargetsAllowed(), warnings,
      events: { backup_success: false, backup_recovered: true, backup_missed_start: true, backup_long_running: true, backup_failed: true, backup_stale: true, storage_failed: true, capacity_warning: true, restore_success: false, restore_failed: true, rehearsal_failed: true, pitr_gap: true, ...storedEvents } as Record<string, boolean>
    };
  }

  async saveNotificationSettings(input: any) {
    const old = this.readSetting<any>('notification_settings', {});
    if (input.provider !== undefined && !isNotificationProvider(input.provider)) throw new BadRequestException('Unsupported notification provider');
    const provider: NotificationProvider = input.provider ?? (isNotificationProvider(old.provider) ? old.provider : 'discord');
    const sameProvider = provider === old.provider;
    const enabled = Boolean(input.enabled);
    const secret = (next: unknown, previous: unknown) => String(next || '').trim() || String(previous || '');
    // Blank fields keep the saved value while the provider is unchanged: webhook URLs embed secrets and are never sent back to the browser.
    const kept = (next: unknown, previous: unknown) => String(next || '').trim() || (sameProvider ? String(previous || '') : '');
    const eventEnabled = (event: NotificationEvent, fallback = true) => input.events?.[event] === undefined ? (old.events?.[event] === undefined ? fallback : Boolean(old.events[event])) : Boolean(input.events[event]);
    const webhookProvider = ['slack', 'teams', 'discord', 'generic'].includes(provider);
    const webhookUrl = webhookProvider ? kept(input.webhookUrl, old.webhookUrl) : '';
    const chatId = provider === 'telegram' ? kept(input.chatId, old.chatId) : String(old.chatId || '');
    const botToken = secret(input.botToken, old.botToken);
    let smtp = old.smtp || {};
    if (webhookProvider && (enabled || String(input.webhookUrl || '').trim())) {
      if (!webhookUrl) throw new BadRequestException('Enter the webhook URL');
      await this.checkWebhookDestination(webhookUrl);
    }
    if (provider === 'telegram' && enabled) {
      if (!botToken || !chatId) throw new BadRequestException('Telegram bot token and chat ID are required');
      if (!/^(-?\d{1,20}|@[A-Za-z0-9_]{5,64})$/.test(chatId)) throw new BadRequestException('Enter a numeric Telegram chat ID or an @channel name');
    }
    if (provider === 'email' && (enabled || input.smtp)) smtp = this.validatedSmtp(input.smtp || {}, sameProvider ? old.smtp || {} : {});
    const value = {
      enabled, provider, webhookUrl, webhookToken: secret(input.webhookToken, old.webhookToken), botToken, chatId, smtp,
      events: { backup_recovered: eventEnabled('backup_recovered'), backup_missed_start: eventEnabled('backup_missed_start'), backup_long_running: eventEnabled('backup_long_running'), backup_success: eventEnabled('backup_success', false), backup_failed: eventEnabled('backup_failed'), backup_stale: eventEnabled('backup_stale'), storage_failed: eventEnabled('storage_failed'), capacity_warning: eventEnabled('capacity_warning'), restore_success: eventEnabled('restore_success', false), restore_failed: eventEnabled('restore_failed'), rehearsal_failed: eventEnabled('rehearsal_failed'), pitr_gap: eventEnabled('pitr_gap') }
    };
    this.writeSetting('notification_settings', value);
    return this.getNotificationSettings();
  }

  private async checkWebhookDestination(url: string) {
    try { await validateWebhookDestination(url); }
    catch (error) {
      if (!(error instanceof NotificationDeliveryError)) throw error;
      if (error.code === 'blocked_address') throw new BadRequestException('The webhook host is, or resolves to, a private, loopback or link-local address, which is blocked. Set NOTIFICATION_ALLOW_PRIVATE_TARGETS=true to allow private intranet webhooks.');
      throw new BadRequestException(error.code === 'dns_failed' ? 'The webhook host could not be resolved' : error.message);
    }
  }

  private validatedSmtp(input: any, previous: any) {
    const field = (key: string) => String(input[key] ?? previous[key] ?? '').trim();
    const host = field('host');
    const security = field('security') || 'starttls';
    if (!(SMTP_SECURITY_MODES as readonly string[]).includes(security)) throw new BadRequestException('Choose implicit TLS, STARTTLS or no TLS for SMTP');
    const port = Number(input.port ?? previous.port ?? (security === 'tls' ? 465 : security === 'starttls' ? 587 : 25));
    const username = field('username');
    const password = String(input.password || '').trim() ? String(input.password) : String(previous.password || '');
    const from = field('from');
    const to = String(input.to ?? previous.to ?? '');
    const email = /^[^\s@<>,;:"'\\()[\]]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(host) && !net.isIP(host)) throw new BadRequestException('Enter a valid SMTP host name');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequestException('Enter an SMTP port between 1 and 65535');
    if (!email.test(from)) throw new BadRequestException('Enter a valid sender address');
    const recipients = parseRecipients(to);
    if (!recipients.length || recipients.length > 20 || /[\r\n]/.test(to) || recipients.some(item => !email.test(item))) throw new BadRequestException('Enter one to 20 valid recipient addresses separated by commas');
    if (/[\r\n]/.test(username) || username.length > 256) throw new BadRequestException('Enter a valid SMTP user name');
    // Credentials are never sent over a connection without TLS.
    if (security === 'none' && (username || String(input.password || '').trim())) throw new BadRequestException('SMTP credentials require implicit TLS or STARTTLS');
    return { host, port, security, username, password: username ? password : '', from, to: recipients.join(', ') };
  }

  notificationEnabled(event: NotificationEvent): boolean {
    const config = this.getNotificationSettings();
    return config.enabled && config.events[event] !== false;
  }

  /** Sends one alert through the configured provider when alerts and this event are enabled. Throws NotificationDeliveryError on failure. */
  async sendNotification(event: NotificationEvent, message: string): Promise<void> {
    if (!this.notificationEnabled(event)) return;
    await this.deliverNotification(event, message);
  }

  /** Sends a test message through the same adapter, guard and redaction path as real alerts, even while alerts are off. */
  async sendTestNotification() {
    const provider = this.getNotificationSettings().provider;
    await this.deliverNotification('test', 'Test notification from VaultBack. Alert delivery through this provider works.');
    return { ok: true, provider };
  }

  private async deliverNotification(event: string, message: string) {
    const config = this.readSetting<any>('notification_settings', {});
    await deliverNotificationRequest(buildNotificationRequest(config, event, redactAlertText(message)));
  }

  /**
   * Records one alert in the Notification outbox; the outbox worker delivers it with bounded retries.
   * `eventId` deduplicates: recording the same ID twice sends one alert.
   */
  notify(event: NotificationEvent, message: string, eventId = uniqueNotificationId(`alert:${event}`)) {
    recordNotification(this.store, { eventId, kind: event as NotificationKind, preference: event, message });
  }

  capacity() {
    const locations = [{ name: 'Application data', path: this.store.dataDir }, { name: 'Local backups', path: path.join(this.store.dataDir, 'backups') }];
    return locations.map(location => {
      try {
        fs.mkdirSync(location.path, { recursive: true });
        const stat = (fs as any).statfsSync(location.path);
        const totalBytes = Number(stat.blocks) * Number(stat.bsize); const freeBytes = Number(stat.bavail) * Number(stat.bsize);
        return { name: location.name, totalBytes, freeBytes, usedPercent: totalBytes ? Math.round(((totalBytes - freeBytes) / totalBytes) * 100) : 0 };
      } catch { return { name: location.name, totalBytes: null, freeBytes: null, usedPercent: null }; }
    });
  }

  setupStatus() {
    const counts = {
      connections: Number((this.store.db.prepare("SELECT COUNT(*) as count FROM database_connections WHERE COALESCE(connection_purpose,'backup') <> 'recovery' AND archived_at IS NULL").get() as any)?.count || 0),
      storage: Number((this.store.db.prepare('SELECT COUNT(*) as count FROM storage_targets WHERE archived_at IS NULL').get() as any)?.count || 0),
      schedules: Number((this.store.db.prepare('SELECT COUNT(*) as count FROM backup_jobs WHERE archived_at IS NULL').get() as any)?.count || 0)
    };
    return { ...counts, complete: counts.connections > 0 && counts.storage > 0 && counts.schedules > 0 };
  }

  recordApiRequest(request: { ip?: string; socket?: { remoteAddress?: string } }) {
    const now = Date.now();
    const windowStart = Math.floor(now / 60000) * 60000;
    const ip = String(request.ip || request.socket?.remoteAddress || 'unknown').trim() || 'unknown';
    const current = this.apiUsage.get(ip);
    const entry = current?.windowStart === windowStart ? current : { windowStart, count: 0, lastSeen: now };
    entry.count += 1;
    entry.lastSeen = now;
    this.apiUsage.set(ip, entry);
    this.pruneApiUsage(now, windowStart);
    this.realtime.publishThrottled('rate_limit', this.listApiUsage({ page: 1, pageSize: 100 }), 750);
  }

  listApiUsage(input: any = {}) {
    const now = Date.now();
    const windowStart = Math.floor(now / 60000) * 60000;
    this.pruneApiUsage(now, windowStart);
    const page = Math.max(1, Number.parseInt(String(input.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(input.pageSize || '25'), 10) || 25));
    const all = [...this.apiUsage.entries()]
      .filter(([, entry]) => entry.windowStart === windowStart)
      .sort((a, b) => b[1].count - a[1].count || b[1].lastSeen - a[1].lastSeen);
    const total = all.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, pageCount);
    const limit = this.configuredRateLimit();
    const resetAt = new Date(windowStart + 60000).toISOString();
    return {
      enabled: isProductionEnvironment(),
      environment: environmentName(),
      windowStartedAt: new Date(windowStart).toISOString(),
      resetAt,
      limit,
      items: all.slice((safePage - 1) * pageSize, safePage * pageSize).map(([ip, entry]) => ({ ip, requests: entry.count, remaining: Math.max(0, limit - entry.count), limit, resetAt })),
      total,
      page: safePage,
      pageSize,
      pageCount
    };
  }

  private pruneApiUsage(now: number, currentWindow: number) {
    for (const [ip, entry] of this.apiUsage) if (entry.windowStart !== currentWindow || now - entry.lastSeen > 120000) this.apiUsage.delete(ip);
    if (this.apiUsage.size <= 2000) return;
    const oldest = [...this.apiUsage.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    for (const [ip] of oldest.slice(0, this.apiUsage.size - 2000)) this.apiUsage.delete(ip);
  }

  exportSafeConfig() {
    const connections = this.store.db.prepare('SELECT id,name,engine,host,port,username,database_name as database,database_scope as databaseScope,database_names as databases,ssl,created_at as createdAt,archived_at as archivedAt FROM database_connections ORDER BY name').all();
    const storage = this.store.db.prepare('SELECT id,name,type,created_at as createdAt,archived_at as archivedAt FROM storage_targets ORDER BY name').all();
    const jobs = this.store.db.prepare('SELECT id,name,database_connection_id as databaseConnectionId,storage_target_id as storageTargetId,database_scope as databaseScope,database_names as databases,backup_layout as backupLayout,backup_objects as backupObjects,insert_mode as insertMode,cron_expression as cronExpression,timezone,enabled,compression,backup_encryption as backupEncryption,retention_count as retentionCount,filename_prefix as filenamePrefix,created_at as createdAt,archived_at as archivedAt FROM backup_jobs ORDER BY name').all();
    return { exportedAt: new Date().toISOString(), warning: 'Reference only: passwords, tokens, storage settings and encrypted values are excluded, and VaultBack cannot import this file. Use the encrypted full export to move a workspace with its credentials.', connections, storage, jobs };
  }

  /** Encryption key status for administrators: key IDs, states and record counts, never key values. */
  encryptionKeys() { return { ...this.store.encryptionKeyStatus(), check: this.store.encryptionStatus() }; }
  rotateEncryptionKey(actor: { userId: string; username?: string | null }) {
    try { return this.store.rotateEncryptionKey(actor); }
    catch (error: any) { throw new BadRequestException(`The encryption key was not rotated: ${String(error?.message || error).slice(0, 200)}`); }
  }

  // Version 3 package: scrypt N=2^17 (128 MiB), 16-character minimum password, and every encryption key in a keyring.
  // The package holds every saved credential and every key, so its password is the only thing protecting them.
  async fullExport(password: string) {
    if (typeof password !== 'string' || password.length < FULL_EXPORT_MIN_PASSWORD) throw new BadRequestException(`Use an export password of at least ${FULL_EXPORT_MIN_PASSWORD} characters`);
    // Sessions and API tokens are live credentials of this instance; the package never carries them
    // (an older package must not bring back tokens revoked since it was made).
    const database = this.store.db.exportWithoutRows(['sessions', 'api_tokens']);
    const payload = Buffer.from(JSON.stringify({ format: 'vaultback-full-export', version: 3, exportedAt: new Date().toISOString(), appVersion: this.appVersion(), platform: process.platform, nodeVersion: process.version, database: database.toString('base64url'), keyring: this.store.keyringPackage(), recovery: { preserveDataDir: true, preserveAppEncryptionKey: true, restartRequired: true } }), 'utf8');
    const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12); const kdfParams = { ...FULL_EXPORT_KDF };
    const key = await this.exportKey(password, salt, kdfParams); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from('vaultback-full-export-v3'));
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    return { format: 'vaultback-encrypted-export', version: 3, kdf: 'scrypt', kdfParams, salt: salt.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') };
  }

  async importFull(input: any, password: string, actorUserId: string, actorUsername = '') {
    const envelope = typeof input === 'string' ? JSON.parse(input) : input;
    const version = Number(envelope?.version);
    if (!envelope || envelope.format !== 'vaultback-encrypted-export' || ![1, 2, 3].includes(version)) throw new BadRequestException('Unsupported VaultBack export package');
    // Packages made before version 3 were limited to 12 characters; they keep that rule so they can still be imported.
    const minimum = version >= 3 ? FULL_EXPORT_MIN_PASSWORD : 12;
    if (typeof password !== 'string' || password.length < minimum) throw new BadRequestException(`Enter the package password (at least ${minimum} characters)`);
    let keys: { legacySecret: string | null; keyring: KeyringFile | null; ring: Keyring }; let database: Buffer;
    try {
      const salt = Buffer.from(String(envelope.salt), 'base64url'); const iv = Buffer.from(String(envelope.iv), 'base64url'); const tag = Buffer.from(String(envelope.tag), 'base64url'); const ciphertext = Buffer.from(String(envelope.ciphertext), 'base64url');
      if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || !ciphertext.length || ciphertext.length > importBodyLimitBytes()) throw new Error('Invalid encrypted package');
      const params = version >= 3 ? this.packageKdfParams(envelope.kdfParams) : LEGACY_EXPORT_KDF;
      const decipher = crypto.createDecipheriv('aes-256-gcm', await this.exportKey(password, salt, params), iv); decipher.setAAD(Buffer.from(version >= 3 ? 'vaultback-full-export-v3' : 'vaultback-full-export-v1')); decipher.setAuthTag(tag); const decoded = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')) as any;
      database = Buffer.from(String(decoded.database || ''), 'base64url');
      if (database.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0' || database.length < 100) throw new Error('The package does not contain a valid VaultBack database');
      keys = this.packageKeys(version, decoded);
    } catch (error: any) { if (error instanceof BadRequestException) throw error; throw new BadRequestException(`Could not decrypt the export package. Check the export password. ${String(error?.message || '').slice(0, 160)}`); }
    this.store.stageImportedDatabase(await this.prepareImportedDatabase(database, actorUserId, actorUsername, keys.ring), { legacySecret: keys.legacySecret, keyring: keys.keyring });
    return { ok: true, requiresRestart: true, message: 'Encrypted configuration staged. Restart VaultBack to activate the imported configuration and its encryption keys.' };
  }

  // Version 1 and 2 packages carry one key; version 3 carries the whole keyring. The original key, if present, is
  // written back to .encryption-key and the rest to .encryption-keyring.json when the import is applied.
  private packageKeys(version: number, decoded: any) {
    if (version < 3) {
      const secret = String(decoded.encryptionKey || '').trim();
      if (!KEY_SECRET_PATTERN.test(secret)) throw new Error('The package does not contain a valid encryption key');
      const kid = keyIdFor(secret);
      return { legacySecret: secret, keyring: null, ring: new Keyring([{ kid, secret, status: 'active', source: 'legacy', createdAt: null, retiredAt: null }], kid, kid, 'file') };
    }
    const file = parseKeyringFile(decoded.keyring);
    const legacy = file.legacyKid ? file.keys.find(key => key.kid === file.legacyKid) : undefined;
    const ring = new Keyring(file.keys.map(key => ({ ...key, source: key.kid === file.legacyKid ? 'legacy' as const : 'file' as const })), file.activeKid, file.legacyKid, 'file', file.legacyRetiredAt ?? null);
    // Only a keyring that does more than repeat the original key needs its own file.
    const needsFile = file.keys.some(key => key.kid !== file.legacyKid);
    return { legacySecret: legacy?.secret ?? null, keyring: needsFile ? { ...file, keys: file.keys.filter(key => key.kid !== file.legacyKid) } : null, ring };
  }

  // Bounded so a crafted package cannot make the server allocate unbounded memory.
  private packageKdfParams(input: any) {
    const N = Number(input?.N); const r = Number(input?.r); const p = Number(input?.p);
    if (![2 ** 17, 2 ** 18].includes(N) || r !== 8 || p !== 1) throw new BadRequestException('The export package uses unsupported key-derivation settings');
    return { N, r, p };
  }

  // Checks the imported database before it can replace the live one: it must be intact and a VaultBack schema,
  // every encrypted value in it must decrypt with the package keys, it must not carry live sessions from the
  // exporting instance, and it records who imported it so the import survives in the audit trail that becomes
  // active after the restart.
  private async prepareImportedDatabase(database: Buffer, actorUserId: string, actorUsername = '', ring?: Keyring) {
    const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
    let imported: InstanceType<typeof SQL.Database> | undefined;
    try {
      imported = new SQL.Database(new Uint8Array(database));
      const integrity = imported.exec('PRAGMA integrity_check')[0]?.values?.[0]?.[0];
      if (integrity !== 'ok') throw new Error('integrity check failed');
      const tables = new Set((imported.exec("SELECT name FROM sqlite_master WHERE type = 'table'")[0]?.values || []).map(row => String(row[0])));
      for (const required of ['users', 'sessions', 'audit_logs', 'app_settings']) if (!tables.has(required)) throw new Error(`missing table ${required}`);
      imported.run('DELETE FROM sessions');
      if (tables.has('api_tokens')) imported.run('DELETE FROM api_tokens');
      const importMetadata = { sessionsCleared: true, apiTokensCleared: tables.has('api_tokens'), importedBy: actorUsername || null, note: 'The importing user may not exist in this database.' };
      const auditColumns = new Set((imported.exec('PRAGMA table_info(audit_logs)')[0]?.values || []).map(row => String(row[1])));
      // A package whose keys cannot read its own credentials would leave this instance unable to use them: refuse it.
      if (ring) {
        const query = (sql: string) => { const result = imported!.exec(sql)[0]; return (result?.values || []).map(values => Object.fromEntries(result.columns.map((column, index) => [column, values[index]]))); };
        for (const value of collectEncryptedValues(query)) {
          try { ring.decrypt(value.value); } catch { throw new Error(`the package keys cannot decrypt ${value.table}.${value.column}; the package was made with a missing or wrong encryption key`); }
        }
      }
      // A package with an audit hash chain gets the import row chained with the package's own chain key, which becomes
      // this instance's key after the restart. A package from an older version gets a plain row; it joins the pre-chain segment.
      const chainKey = ring && auditColumns.has('hash') ? this.packageAuditChainKey(imported, ring) : null;
      if (chainKey) {
        appendAuditRow(sqlJsAuditStore(imported), chainKey, { userId: actorUserId, actorName: actorUsername || null, action: 'config.full_import', metadata: importMetadata, ip: currentAuditContext()?.ip ?? null }, this.store.now());
      } else imported.run('INSERT INTO audit_logs (id,user_id,action,entity_type,entity_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?)', [crypto.randomUUID(), actorUserId, 'config.full_import', null, null, JSON.stringify(importMetadata), this.store.now()]);
      return Buffer.from(imported.export());
    } catch (error: any) {
      throw new BadRequestException(`The package does not contain a usable VaultBack database: ${String(error?.message || error).slice(0, 160)}`);
    } finally {
      imported?.close();
    }
  }

  // The stored chain key (audit_chain_key) when the package has one, otherwise the derivation from its original key.
  private packageAuditChainKey(imported: { exec(sql: string): any[] }, ring: Keyring) {
    const stored = imported.exec("SELECT value FROM app_settings WHERE key = 'audit_chain_key'")[0]?.values?.[0]?.[0];
    if (typeof stored === 'string') { const key = Buffer.from(ring.decrypt<string>(stored), 'base64url'); if (key.length === 32) return key; }
    return deriveAuditChainKey(ring.material(ring.legacyKid && ring.has(ring.legacyKid) ? ring.legacyKid : ring.activeKid));
  }
  // scrypt memory is 128 * N * r bytes (128 MiB at N=2^17); maxmem leaves headroom above Node's 32 MiB default.
  private exportKey(password: string, salt: Buffer, params: { N: number; r: number; p: number }) {
    return new Promise<Buffer>((resolve, reject) => crypto.scrypt(password, salt, 32, { ...params, maxmem: 128 * params.N * params.r + 64 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key)));
  }

  requestRestart(userId: string) {
    this.audit(userId, 'system.restart');
    const timer = setTimeout(() => {
      try { process.kill(process.pid, 'SIGTERM'); } catch (error: any) { this.logger.error(`Restart request failed: ${String(error?.message || error)}`); }
    }, 350);
    timer.unref?.();
    return { ok: true, message: 'Restart requested. The service manager should bring VaultBack back online shortly.' };
  }

  /**
   * Records an alert in the Notification outbox at most once per cooldown for `event` and `key`. Returns
   * whether a row was recorded. Nothing is recorded while alerts or this event are off. The cooldown starts
   * only when the outbox delivers the alert: while one is pending no second row is added, and after a
   * dead-lettered or suppressed one the next check records a new alert.
   */
  notifyOnce(event: NotificationEvent, key: string, message: string, cooldownMinutes = 60): boolean {
    if (!this.notificationEnabled(event)) return false;
    const prefix = `cooldown:${event}:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}:`;
    const since = new Date(Date.now() - cooldownMinutes * 60 * 1000).toISOString();
    const open = this.store.db.prepare("SELECT 1 AS found FROM notification_outbox WHERE substr(event_id,1,?)=? AND (status='pending' OR (status='delivered' AND delivered_at>?)) LIMIT 1").get(prefix.length, prefix, since);
    if (open) return false;
    recordNotification(this.store, { eventId: `${prefix}${crypto.randomUUID()}`, kind: event as NotificationKind, preference: event, message });
    return true;
  }

  listAudit(input: any = {}) {
    const page = Math.max(1, Number.parseInt(String(input.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(input.pageSize || '25'), 10) || 25));
    const offset = (page - 1) * pageSize;
    const search = String(input.search || '').trim().toLowerCase();
    const where = search ? `WHERE LOWER(a.action || ' ' || COALESCE(a.entity_type,'') || ' ' || COALESCE(a.metadata_json,'') || ' ' || COALESCE(u.username,a.actor_name,'') || ' ' || COALESCE(a.ip,'') || ' ' || COALESCE(a.outcome,'')) LIKE ?` : '';
    const params = search ? [`%${search}%`] : [];
    const total = Number((this.store.db.prepare(`SELECT COUNT(*) as count FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ${where}`).get(...params) as any)?.count || 0);
    const items = this.store.db.prepare(`SELECT a.id,a.sequence,a.action,a.entity_type as entityType,a.entity_id as entityId,a.metadata_json as metadataJson,a.created_at as createdAt,a.ip,a.outcome,COALESCE(u.username,a.actor_name) as username FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ${where} ORDER BY a.created_at DESC, a.sequence DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset) as any[];
    return { items: items.map(item => { let metadata: unknown = {}; try { metadata = JSON.parse(item.metadataJson || '{}'); } catch {} return { ...item, metadata }; }), total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
  }

  verifyAudit() { return this.store.verifyAuditChain(); }

  // Full audit rows with their chain fields, oldest first (pre-chain rows, then the chain), for CSV or JSON download.
  // Dates are ISO timestamps or YYYY-MM-DD; a date-only "to" includes that whole day (UTC).
  exportAudit(input: { format?: string; from?: string; to?: string } = {}) {
    const format = String(input.format || 'json').toLowerCase();
    if (format !== 'json' && format !== 'csv') throw new BadRequestException('Choose format json or csv');
    const parse = (value: unknown, endOfDay: boolean) => {
      const text = String(value || '').trim(); if (!text) return null;
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
      const parsed = new Date(dateOnly ? `${text}T00:00:00.000Z` : text);
      if (Number.isNaN(parsed.getTime())) throw new BadRequestException('Use ISO dates (YYYY-MM-DD or a full timestamp) for from and to');
      if (dateOnly && endOfDay) parsed.setUTCDate(parsed.getUTCDate() + 1);
      return { iso: parsed.toISOString(), exclusive: dateOnly && endOfDay };
    };
    const from = parse(input.from, false); const to = parse(input.to, true);
    if (from && to && (to.exclusive ? from.iso >= to.iso : from.iso > to.iso)) throw new BadRequestException('The from date must not be after the to date');
    const conditions: string[] = []; const params: unknown[] = [];
    if (from) { conditions.push('created_at >= ?'); params.push(from.iso); }
    if (to) { conditions.push(to.exclusive ? 'created_at < ?' : 'created_at <= ?'); params.push(to.iso); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.store.db.prepare(`SELECT ${AUDIT_ROW_COLUMNS} FROM audit_logs ${where} ORDER BY sequence IS NOT NULL, sequence, id`).all(...params) as AuditRow[];
    const integrity = this.store.verifyAuditChain();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filters = { from: input.from || null, to: input.to || null };
    if (format === 'csv') return { format, rows: rows.length, filters, filename: `vaultback-audit-${stamp}.csv`, contentType: 'text/csv; charset=utf-8', body: auditRowsToCsv(rows), integrity };
    const body = JSON.stringify({ format: 'vaultback-audit-export', version: 1, exportedAt: new Date().toISOString(), filters, integrity, rows }, null, 2);
    return { format, rows: rows.length, filters, filename: `vaultback-audit-${stamp}.json`, contentType: 'application/json; charset=utf-8', body, integrity };
  }

  private appVersion() {
    try { return String(JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version || '0.0.0'); } catch { return '0.0.0'; }
  }

  getAppVersion() { return this.appVersion(); }

  private updateManifestUrl() {
    return String(process.env.UPDATE_MANIFEST_URL || 'https://github.com/dr-rei/VaultBack/releases/latest/download/latest.json').trim();
  }

  private updateStatusPath() { return path.join(this.store.dataDir, 'update-status.json'); }

  private readUpdateStatus(): Record<string, any> {
    try { return JSON.parse(fs.readFileSync(this.updateStatusPath(), 'utf8')); } catch { return {}; }
  }

  private writeUpdateStatus(value: Record<string, unknown>) {
    const file = this.updateStatusPath(); const temporary = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(temporary, `${JSON.stringify({ ...this.readUpdateStatus(), ...value, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 }); fs.renameSync(temporary, file);
  }

  private compareVersions(left: string, right: string) {
    const parse = (value: string) => String(value).replace(/^v/, '').split('-')[0].split('.').map(part => Number.parseInt(part, 10) || 0);
    const a = parse(left); const b = parse(right);
    for (let index = 0; index < 3; index += 1) if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) - (b[index] || 0);
    return 0;
  }

  private releaseArtifact(manifest: ReleaseManifest) {
    const key = `${process.platform}-${process.arch}`; const artifact = manifest.artifacts?.[key];
    if (!artifact || !/^https:\/\//i.test(String(artifact.url || '')) || !/^[a-f0-9]{64}$/i.test(String(artifact.sha256 || ''))) return null;
    return { key, url: String(artifact.url), sha256: String(artifact.sha256).toLowerCase(), bytes: Number(artifact.bytes || 0) || undefined };
  }

  private releaseHistory(value: unknown, currentVersion: string, latest?: NormalizedReleaseSummary) {
    const candidates = Array.isArray(value) ? value : [];
    const summaries = candidates.map(item => {
      const release = item as ReleaseSummary;
      const version = String(release?.version || '').replace(/^v/, '');
      const releaseNotesUrl = String(release?.releaseNotesUrl || '');
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || !/^https:\/\//i.test(releaseNotesUrl)) return null;
      return { version, releaseNotesUrl, publishedAt: String(release?.publishedAt || '') };
    }).filter((release): release is NormalizedReleaseSummary => Boolean(release));
    if (latest?.version && latest.releaseNotesUrl && !summaries.some(release => release.version === latest.version)) summaries.push(latest);
    return summaries.filter(release => this.compareVersions(release.version, currentVersion) > 0).sort((left, right) => this.compareVersions(right.version, left.version));
  }

  private updateLockPath() { return path.join(this.store.dataDir, 'update.lock'); }

  private updateSignatureUrl(manifestUrl: string) {
    return String(process.env.UPDATE_SIGNATURE_URL || '').trim() || `${manifestUrl}.sig`;
  }

  // The pinned key, or null when none is configured (in-app updates are then refused).
  private updatePublicKey() {
    try { return loadUpdatePublicKey(); } catch (error: any) { throw new BadRequestException(String(error?.message || error)); }
  }

  updateInfo() {
    const saved = this.readUpdateStatus(); const currentVersion = this.appVersion(); const latest = saved.latestVersion ? String(saved.latestVersion) : '';
    const latestRelease = latest && /^https:\/\//i.test(String(saved.releaseNotesUrl || '')) ? { version: latest, releaseNotesUrl: String(saved.releaseNotesUrl), publishedAt: String(saved.publishedAt || '') } : undefined;
    let signingKeyConfigured = false; try { signingKeyConfigured = Boolean(loadUpdatePublicKey()); } catch { signingKeyConfigured = false; }
    return { enabled: Boolean(this.updateManifestUrl()), signingKeyConfigured, updateInProgress: updateLockHeld(this.updateLockPath()), currentVersion, channel: String(process.env.UPDATE_CHANNEL || 'stable'), latestVersion: latest || null, updateAvailable: Boolean(signingKeyConfigured && latest && this.compareVersions(latest, currentVersion) > 0 && saved.artifact && saved.manifestText), releaseNotesUrl: saved.releaseNotesUrl || null, publishedAt: saved.publishedAt || null, releases: this.releaseHistory(saved.releases, currentVersion, latestRelease), checkedAt: saved.checkedAt || null, status: saved.state || 'not_checked', progress: Number(saved.progress || 0), error: saved.error || '' };
  }

  // Scheduled checks skip quietly when no signing key is configured instead of recording a failure every 15 minutes.
  async scheduledUpdateCheck() {
    try { if (!loadUpdatePublicKey()) return; } catch { return; }
    await this.checkForUpdate();
  }

  async checkForUpdate() {
    // While an update runs, its script owns the status file; a check would overwrite its progress.
    if (updateLockHeld(this.updateLockPath())) return this.updateInfo();
    try {
      return await this.checkForUpdateRemote();
    } catch (error: any) {
      const message = String(error?.message || error).slice(0, 500);
      this.writeUpdateStatus({ state: 'failed', checkedAt: new Date().toISOString(), error: message, artifact: null, manifestText: null, manifestSignature: null });
      throw error;
    }
  }

  private async fetchUpdateText(url: string, label: 'manifest' | 'signature') {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { accept: 'application/json, text/plain', 'user-agent': `VaultBack/${this.appVersion()}` } });
    if (new URL(response.url || url).protocol !== 'https:') throw new BadRequestException(`The update server redirected the ${label} to an insecure URL.`);
    if (response.status === 404) throw new BadRequestException(label === 'manifest' ? 'No published release manifest was found. Publish a successful release containing latest.json first.' : 'The release manifest has no signature file (latest.json.sig). Updates are refused until the release is signed.');
    if (!response.ok) throw new BadRequestException(`Update server returned HTTP ${response.status} for the ${label}.`);
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new BadRequestException(`The update ${label} is too large.`);
    return text;
  }

  // Parses a manifest only after its detached Ed25519 signature has been checked with the pinned key,
  // and accepts an artifact only from the manifest host (or UPDATE_ARTIFACT_HOSTS).
  private verifiedManifest(manifestUrl: string, text: string, signature: string) {
    const pinned = this.updatePublicKey();
    if (!pinned) throw new BadRequestException(UPDATE_KEY_MISSING_MESSAGE);
    if (!verifyManifestSignature(text, signature, pinned.key)) throw new BadRequestException('The update manifest signature is missing or invalid. The update was refused.');
    let manifest: ReleaseManifest;
    try { manifest = JSON.parse(text) as ReleaseManifest; } catch { throw new BadRequestException('Update manifest is not valid JSON.'); }
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(manifest.version || ''))) throw new BadRequestException('Update manifest has an invalid version.');
    const artifact = this.releaseArtifact(manifest); const hosts = allowedArtifactHosts(manifestUrl);
    if (artifact && !isAllowedArtifactUrl(artifact.url, hosts)) throw new BadRequestException(`The release artifact host is not allowed. Artifacts must come from ${hosts.join(', ')}; set UPDATE_ARTIFACT_HOSTS to allow another host.`);
    return { manifest, artifact };
  }

  private async checkForUpdateRemote() {
    const manifestUrl = this.updateManifestUrl();
    if (!/^https:\/\//i.test(manifestUrl)) throw new BadRequestException('UPDATE_MANIFEST_URL must use HTTPS.');
    if (!this.updatePublicKey()) throw new BadRequestException(UPDATE_KEY_MISSING_MESSAGE);
    const signatureUrl = this.updateSignatureUrl(manifestUrl);
    if (!/^https:\/\//i.test(signatureUrl)) throw new BadRequestException('UPDATE_SIGNATURE_URL must use HTTPS.');
    const manifestText = await this.fetchUpdateText(manifestUrl, 'manifest');
    const manifestSignature = (await this.fetchUpdateText(signatureUrl, 'signature')).trim();
    const { manifest, artifact } = this.verifiedManifest(manifestUrl, manifestText, manifestSignature);
    const currentVersion = this.appVersion(); const available = Boolean(artifact && this.compareVersions(String(manifest.version), currentVersion) > 0);
    const releaseNotesUrl = /^https:\/\//i.test(String(manifest.releaseNotesUrl || '')) ? String(manifest.releaseNotesUrl) : '';
    const releases = Array.isArray(manifest.releases) ? manifest.releases : [{ version: String(manifest.version), releaseNotesUrl, publishedAt: String(manifest.publishedAt || '') }];
    this.writeUpdateStatus({ state: available ? 'available' : 'current', checkedAt: new Date().toISOString(), currentVersion, latestVersion: String(manifest.version), channel: String(manifest.channel || process.env.UPDATE_CHANNEL || 'stable'), releaseNotesUrl, publishedAt: manifest.publishedAt || '', releases, artifact: artifact || null, manifestUrl, manifestText, manifestSignature, error: '' });
    const result = this.updateInfo();
    this.realtime.publish('updates', result);
    return result;
  }

  startUpdate(userId: string) {
    const saved = this.readUpdateStatus(); const currentVersion = this.appVersion(); const manifestUrl = this.updateManifestUrl();
    if (!saved.manifestText || !saved.manifestSignature || saved.manifestUrl !== manifestUrl) throw new BadRequestException('Check for a newer release before starting an update.');
    // Re-verify the saved manifest: the artifact URL and checksum come only from signed bytes, never from the status file.
    const { manifest, artifact } = this.verifiedManifest(manifestUrl, String(saved.manifestText), String(saved.manifestSignature));
    const targetVersion = String(manifest.version);
    if (!artifact || this.compareVersions(targetVersion, currentVersion) <= 0) throw new BadRequestException('Check for a newer release before starting an update.');
    const lockFile = this.updateLockPath();
    if (!acquireUpdateLock(lockFile, targetVersion)) throw new ConflictException('An update is already in progress. Wait for it to finish; a lock older than two hours, or one whose process has exited, is cleared automatically.');
    const script = path.join(process.cwd(), 'scripts', 'update.mjs'); const configuredProtocol = String(process.env.APP_PROTOCOL || 'http').toLowerCase(); const protocol = configuredProtocol === 'https' || configuredProtocol === 'both' ? 'https' : 'http'; const port = configuredProtocol === 'both' ? Number(process.env.HTTPS_PORT || 3443) : Number(process.env.PORT || 3010); const healthUrl = `${protocol}://127.0.0.1:${port}/api/health`; const healthHost = String(process.env.APP_DOMAIN || '127.0.0.1').split(',')[0].trim() || '127.0.0.1';
    const scriptArgs = [script, '--app-root', process.cwd(), '--data-dir', this.store.dataDir, '--lock-file', lockFile, '--version', targetVersion, '--url', artifact.url, '--sha256', artifact.sha256, '--health-url', healthUrl, '--health-host', healthHost, ...(process.env.UPDATE_PM2_APP ? ['--pm2-app', String(process.env.UPDATE_PM2_APP)] : [])];
    const sessionLauncher = process.platform === 'win32' ? '' : ['/usr/bin/setsid', '/bin/setsid'].find(candidate => fs.existsSync(candidate)) || '';
    const command = sessionLauncher || process.execPath;
    const commandArgs = sessionLauncher ? [process.execPath, ...scriptArgs] : scriptArgs;
    const updateLog = path.join(this.store.dataDir, 'logs', 'update.log');
    try {
      fs.mkdirSync(path.dirname(updateLog), { recursive: true });
      const logFd = fs.openSync(updateLog, 'a');
      try {
        // The update script gets a minimal environment: no credentials, encryption keys or other settings.
        const child = spawn(command, commandArgs, { cwd: process.cwd(), detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, env: minimalUpdateEnvironment(process.env) });
        child.once('error', error => { releaseUpdateLock(lockFile); this.writeUpdateStatus({ state: 'failed', error: String(error.message || error).slice(0, 300) }); });
        child.unref();
      } finally {
        fs.closeSync(logFd);
      }
    } catch (error) {
      releaseUpdateLock(lockFile);
      throw error;
    }
    this.writeUpdateStatus({ state: 'queued', progress: 0, targetVersion, error: '' }); this.realtime.publish('updates', this.updateInfo()); this.audit(userId, 'system.update.start', undefined, targetVersion);
    const timer = setTimeout(() => { try { process.kill(process.pid, 'SIGTERM'); } catch (error: any) { this.logger.error(`Update shutdown failed: ${String(error?.message || error)}`); } }, 900); timer.unref?.();
    return { ok: true, state: 'queued', targetVersion, message: 'Update started. The application will restart through its configured process manager.' };
  }

  audit(userId: string | null, action: string, entityType?: string, entityId?: string, metadata?: unknown) {
    this.store.appendAudit({ userId, action, entityType: entityType || null, entityId: entityId || null, metadata });
  }
}
