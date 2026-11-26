import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import initSqlJs from 'sql.js';
import { configuredEnvValue, environmentName, isProductionEnvironment, rateLimitPerMinute, RuntimeEnvironment } from '../common/app-config';
import { DatabaseService } from '../database/database.service';
import { RealtimeService } from './realtime.service';

export type NotificationEvent = 'backup_recovered' | 'backup_missed_start' | 'backup_long_running' | 'backup_success' | 'backup_failed' | 'backup_retry' | 'backup_stale' | 'storage_failed' | 'capacity_warning';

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
    const config = this.readSetting<any>('notification_settings', { enabled: false, provider: 'discord', webhookUrl: '', botToken: '', chatId: '', events: { backup_success: false, backup_failed: true, backup_retry: true, backup_stale: true, storage_failed: true, capacity_warning: true } });
    return { enabled: Boolean(config.enabled), provider: config.provider || 'discord', webhookConfigured: Boolean(config.webhookUrl || config.botToken), events: { backup_success: false, backup_recovered: true, backup_missed_start: true, backup_long_running: true, backup_failed: true, backup_retry: true, backup_stale: true, storage_failed: true, capacity_warning: true, ...config.events } };
  }

  saveNotificationSettings(input: any) {
    const provider = ['discord', 'telegram', 'generic'].includes(input.provider) ? input.provider : 'discord';
    if (input.enabled && provider !== 'telegram' && !String(input.webhookUrl || '').startsWith('https://')) throw new BadRequestException('Use an HTTPS webhook URL');
    if (input.enabled && provider === 'telegram' && (!input.botToken || !input.chatId)) throw new BadRequestException('Telegram bot token and chat ID are required');
    const old = this.readSetting<any>('notification_settings', {});
    const secret = (next: unknown, previous: unknown) => String(next || '').trim() || String(previous || '');
    const eventEnabled = (event: NotificationEvent, fallback = true) => input.events?.[event] === undefined ? (old.events?.[event] === undefined ? fallback : Boolean(old.events[event])) : Boolean(input.events[event]);
    const value = { enabled: Boolean(input.enabled), provider, webhookUrl: String(input.webhookUrl || '').trim(), webhookToken: secret(input.webhookToken, old.webhookToken), botToken: secret(input.botToken, old.botToken), chatId: String(input.chatId || '').trim(), events: { backup_recovered: eventEnabled('backup_recovered'), backup_missed_start: eventEnabled('backup_missed_start'), backup_long_running: eventEnabled('backup_long_running'), backup_success: eventEnabled('backup_success', false), backup_failed: eventEnabled('backup_failed'), backup_retry: eventEnabled('backup_retry'), backup_stale: eventEnabled('backup_stale'), storage_failed: eventEnabled('storage_failed'), capacity_warning: eventEnabled('capacity_warning') } };
    this.writeSetting('notification_settings', value);
    return this.getNotificationSettings();
  }

  notificationEnabled(event: NotificationEvent): boolean {
    const config = this.getNotificationSettings();
    return config.enabled && config.events[event] !== false;
  }

  async sendNotification(event: NotificationEvent, message: string): Promise<void> {
    if (!this.notificationEnabled(event)) return;
    const config = this.readSetting<any>('notification_settings', {});
    const telegram = config.provider === 'telegram';
    message = message.slice(0,telegram ? 4096 : config.provider === 'discord' ? 2000 : 8000);
    const url = telegram ? `https://api.telegram.org/bot${encodeURIComponent(config.botToken)}/sendMessage` : String(config.webhookUrl);
    const body = telegram ? { chat_id: config.chatId, text: message } : config.provider === 'discord' ? { content: message } : { event, message, service: 'vaultback' };
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (!telegram && config.webhookToken) headers.authorization = `Bearer ${config.webhookToken}`;
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Notification provider returned HTTP ${response.status}`);
  }

  async notify(event: NotificationEvent, message: string) {
    try { await this.sendNotification(event,message); }
    catch { this.logger.warn('Notification delivery failed'); }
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
      connections: Number((this.store.db.prepare("SELECT COUNT(*) as count FROM database_connections WHERE COALESCE(connection_purpose,'backup') <> 'recovery'").get() as any)?.count || 0),
      storage: Number((this.store.db.prepare('SELECT COUNT(*) as count FROM storage_targets').get() as any)?.count || 0),
      schedules: Number((this.store.db.prepare('SELECT COUNT(*) as count FROM backup_jobs').get() as any)?.count || 0)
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
    const connections = this.store.db.prepare('SELECT id,name,engine,host,port,username,database_name as database,database_scope as databaseScope,database_names as databases,ssl,created_at as createdAt FROM database_connections ORDER BY name').all();
    const storage = this.store.db.prepare('SELECT id,name,type,created_at as createdAt FROM storage_targets ORDER BY name').all();
    const jobs = this.store.db.prepare('SELECT id,name,database_connection_id as databaseConnectionId,storage_target_id as storageTargetId,database_scope as databaseScope,database_names as databases,backup_layout as backupLayout,backup_objects as backupObjects,insert_mode as insertMode,cron_expression as cronExpression,timezone,enabled,compression,backup_encryption as backupEncryption,retention_count as retentionCount,filename_prefix as filenamePrefix,created_at as createdAt FROM backup_jobs ORDER BY name').all();
    return { exportedAt: new Date().toISOString(), warning: 'Secrets are intentionally excluded. Re-enter credentials after importing.', connections, storage, jobs };
  }

  fullExport(password: string) {
    this.requireExportPassword(password);
    const database = fs.readFileSync(this.store.databaseFilePath());
    const payload = Buffer.from(JSON.stringify({ format: 'vaultback-full-export', version: 2, exportedAt: new Date().toISOString(), appVersion: this.appVersion(), platform: process.platform, nodeVersion: process.version, database: database.toString('base64url'), encryptionKey: this.store.encryptionKeyValue(), recovery: { preserveDataDir: true, preserveAppEncryptionKey: true, restartRequired: true } }), 'utf8');
    const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12); const key = this.exportKey(password, salt); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from('vaultback-full-export-v1'));
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    return { format: 'vaultback-encrypted-export', version: 2, kdf: 'scrypt', salt: salt.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') };
  }

  async importFull(input: any, password: string, actorUserId: string, actorUsername = '') {
    this.requireExportPassword(password); const envelope = typeof input === 'string' ? JSON.parse(input) : input;
    if (!envelope || envelope.format !== 'vaultback-encrypted-export' || ![1, 2].includes(Number(envelope.version))) throw new BadRequestException('Unsupported VaultBack export package');
    try {
      const salt = Buffer.from(String(envelope.salt), 'base64url'); const iv = Buffer.from(String(envelope.iv), 'base64url'); const tag = Buffer.from(String(envelope.tag), 'base64url'); const ciphertext = Buffer.from(String(envelope.ciphertext), 'base64url');
      if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || !ciphertext.length || ciphertext.length > 50 * 1024 * 1024) throw new Error('Invalid encrypted package');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.exportKey(password, salt), iv); decipher.setAAD(Buffer.from('vaultback-full-export-v1')); decipher.setAuthTag(tag); const decoded = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')) as any;
      const database = Buffer.from(String(decoded.database || ''), 'base64url'); const encryptionKey = String(decoded.encryptionKey || '').trim(); if (database.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0' || database.length < 100 || !/^[a-zA-Z0-9_-]{32,256}$/.test(encryptionKey)) throw new Error('The package does not contain a valid VaultBack database and encryption key');
      this.store.stageImportedDatabase(await this.prepareImportedDatabase(database, actorUserId, actorUsername), encryptionKey); return { ok: true, requiresRestart: true, message: 'Encrypted configuration staged. Restart VaultBack to activate the imported configuration.' };
    } catch (error: any) { if (error instanceof BadRequestException) throw error; throw new BadRequestException(`Could not decrypt the export package. Check the export password. ${String(error?.message || '').slice(0, 160)}`); }
  }

  // Checks the imported database before it can replace the live one: it must be intact and a VaultBack schema,
  // it must not carry live sessions from the exporting instance, and it records who imported it so the
  // import survives in the audit trail that becomes active after the restart.
  private async prepareImportedDatabase(database: Buffer, actorUserId: string, actorUsername = '') {
    const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
    let imported: InstanceType<typeof SQL.Database> | undefined;
    try {
      imported = new SQL.Database(new Uint8Array(database));
      const integrity = imported.exec('PRAGMA integrity_check')[0]?.values?.[0]?.[0];
      if (integrity !== 'ok') throw new Error('integrity check failed');
      const tables = new Set((imported.exec("SELECT name FROM sqlite_master WHERE type = 'table'")[0]?.values || []).map(row => String(row[0])));
      for (const required of ['users', 'sessions', 'audit_logs', 'app_settings']) if (!tables.has(required)) throw new Error(`missing table ${required}`);
      imported.run('DELETE FROM sessions');
      imported.run('INSERT INTO audit_logs (id,user_id,action,entity_type,entity_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?)', [crypto.randomUUID(), actorUserId, 'config.full_import', null, null, JSON.stringify({ sessionsCleared: true, importedBy: actorUsername || null, note: 'The importing user may not exist in this database.' }), this.store.now()]);
      return Buffer.from(imported.export());
    } catch (error: any) {
      throw new BadRequestException(`The package does not contain a usable VaultBack database: ${String(error?.message || error).slice(0, 160)}`);
    } finally {
      imported?.close();
    }
  }

  private requireExportPassword(password: string) { if (typeof password !== 'string' || password.length < 12) throw new BadRequestException('Use an export password of at least 12 characters'); }
  private exportKey(password: string, salt: Buffer) { return crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }); }

  requestRestart(userId: string) {
    this.audit(userId, 'system.restart');
    const timer = setTimeout(() => {
      try { process.kill(process.pid, 'SIGTERM'); } catch (error: any) { this.logger.error(`Restart request failed: ${String(error?.message || error)}`); }
    }, 350);
    timer.unref?.();
    return { ok: true, message: 'Restart requested. The service manager should bring VaultBack back online shortly.' };
  }

  async notifyOnce(event: NotificationEvent, key: string, message: string, cooldownMinutes = 60) {
    const settingKey = `notification:last:${event}:${key}`;
    const last = this.readSetting<number>(settingKey, 0);
    if (Date.now() - last < cooldownMinutes * 60 * 1000) return;
    this.writeSetting(settingKey, Date.now());
    await this.notify(event, message);
  }

  listAudit(input: any = {}) {
    const page = Math.max(1, Number.parseInt(String(input.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(input.pageSize || '25'), 10) || 25));
    const offset = (page - 1) * pageSize;
    const search = String(input.search || '').trim().toLowerCase();
    const where = search ? `WHERE LOWER(a.action || ' ' || COALESCE(a.entity_type,'') || ' ' || COALESCE(a.metadata_json,'') || ' ' || COALESCE(u.username,'')) LIKE ?` : '';
    const params = search ? [`%${search}%`] : [];
    const total = Number((this.store.db.prepare(`SELECT COUNT(*) as count FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ${where}`).get(...params) as any)?.count || 0);
    const items = this.store.db.prepare(`SELECT a.id,a.action,a.entity_type as entityType,a.entity_id as entityId,a.metadata_json as metadataJson,a.created_at as createdAt,u.username FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ${where} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset) as any[];
    return { items: items.map(item => { let metadata: unknown = {}; try { metadata = JSON.parse(item.metadataJson || '{}'); } catch {} return { ...item, metadata }; }), total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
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

  updateInfo() {
    const saved = this.readUpdateStatus(); const currentVersion = this.appVersion(); const latest = saved.latestVersion ? String(saved.latestVersion) : '';
    const latestRelease = latest && /^https:\/\//i.test(String(saved.releaseNotesUrl || '')) ? { version: latest, releaseNotesUrl: String(saved.releaseNotesUrl), publishedAt: String(saved.publishedAt || '') } : undefined;
    return { enabled: Boolean(this.updateManifestUrl()), currentVersion, channel: String(process.env.UPDATE_CHANNEL || 'stable'), latestVersion: latest || null, updateAvailable: Boolean(latest && this.compareVersions(latest, currentVersion) > 0 && saved.artifact), releaseNotesUrl: saved.releaseNotesUrl || null, publishedAt: saved.publishedAt || null, releases: this.releaseHistory(saved.releases, currentVersion, latestRelease), checkedAt: saved.checkedAt || null, status: saved.state || 'not_checked', progress: Number(saved.progress || 0), error: saved.error || '' };
  }

  async checkForUpdate() {
    try {
      return await this.checkForUpdateRemote();
    } catch (error: any) {
      const message = String(error?.message || error).slice(0, 500);
      this.writeUpdateStatus({ state: 'failed', checkedAt: new Date().toISOString(), error: message });
      throw error;
    }
  }

  private async checkForUpdateRemote() {
    const manifestUrl = this.updateManifestUrl();
    if (!/^https:\/\//i.test(manifestUrl)) throw new BadRequestException('UPDATE_MANIFEST_URL must use HTTPS.');
    const response = await fetch(manifestUrl, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { accept: 'application/json', 'user-agent': `VaultBack/${this.appVersion()}` } });
    if (new URL(response.url).protocol !== 'https:') throw new BadRequestException('The update server redirected to an insecure URL.');
    if (response.status === 404) throw new BadRequestException('No published release manifest was found. Publish a successful release containing latest.json first.');
    if (!response.ok) throw new BadRequestException(`Update server returned HTTP ${response.status}.`);
    const manifest = await response.json() as ReleaseManifest;
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(manifest.version || ''))) throw new BadRequestException('Update manifest has an invalid version.');
    const artifact = this.releaseArtifact(manifest); const currentVersion = this.appVersion(); const available = Boolean(artifact && this.compareVersions(String(manifest.version), currentVersion) > 0);
    const releaseNotesUrl = /^https:\/\//i.test(String(manifest.releaseNotesUrl || '')) ? String(manifest.releaseNotesUrl) : '';
    const releases = Array.isArray(manifest.releases) ? manifest.releases : [{ version: String(manifest.version), releaseNotesUrl, publishedAt: String(manifest.publishedAt || '') }];
    this.writeUpdateStatus({ state: available ? 'available' : 'current', checkedAt: new Date().toISOString(), currentVersion, latestVersion: String(manifest.version), channel: String(manifest.channel || process.env.UPDATE_CHANNEL || 'stable'), releaseNotesUrl, publishedAt: manifest.publishedAt || '', releases, artifact: artifact || null, error: '' });
    const result = this.updateInfo();
    this.realtime.publish('updates', result);
    return result;
  }

  startUpdate(userId: string) {
    const saved = this.readUpdateStatus(); const currentVersion = this.appVersion(); const targetVersion = String(saved.latestVersion || '');
    if (!saved.artifact || !targetVersion || this.compareVersions(targetVersion, currentVersion) <= 0) throw new BadRequestException('Check for a newer release before starting an update.');
    const script = path.join(process.cwd(), 'scripts', 'update.mjs'); const configuredProtocol = String(process.env.APP_PROTOCOL || 'http').toLowerCase(); const protocol = configuredProtocol === 'https' || configuredProtocol === 'both' ? 'https' : 'http'; const port = configuredProtocol === 'both' ? Number(process.env.HTTPS_PORT || 3443) : Number(process.env.PORT || 3010); const healthUrl = `${protocol}://127.0.0.1:${port}/api/health`; const healthHost = String(process.env.APP_DOMAIN || '127.0.0.1').split(',')[0].trim() || '127.0.0.1';
    this.writeUpdateStatus({ state: 'queued', progress: 0, targetVersion, error: '' }); this.realtime.publish('updates', this.updateInfo()); this.audit(userId, 'system.update.start', undefined, targetVersion);
    const scriptArgs = [script, '--app-root', process.cwd(), '--data-dir', this.store.dataDir, '--version', targetVersion, '--url', String(saved.artifact.url), '--sha256', String(saved.artifact.sha256), '--health-url', healthUrl, '--health-host', healthHost, ...(process.env.UPDATE_PM2_APP ? ['--pm2-app', String(process.env.UPDATE_PM2_APP)] : [])];
    const sessionLauncher = process.platform === 'win32' ? '' : ['/usr/bin/setsid', '/bin/setsid'].find(candidate => fs.existsSync(candidate)) || '';
    const command = sessionLauncher || process.execPath;
    const commandArgs = sessionLauncher ? [process.execPath, ...scriptArgs] : scriptArgs;
    const updateLog = path.join(this.store.dataDir, 'logs', 'update.log');
    fs.mkdirSync(path.dirname(updateLog), { recursive: true });
    const logFd = fs.openSync(updateLog, 'a');
    try {
      const child = spawn(command, commandArgs, { cwd: process.cwd(), detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, env: process.env });
      child.once('error', error => this.writeUpdateStatus({ state: 'failed', error: String(error.message || error).slice(0, 300) }));
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
    const timer = setTimeout(() => { try { process.kill(process.pid, 'SIGTERM'); } catch (error: any) { this.logger.error(`Update shutdown failed: ${String(error?.message || error)}`); } }, 900); timer.unref?.();
    return { ok: true, state: 'queued', targetVersion, message: 'Update started. The application will restart through its configured process manager.' };
  }

  audit(userId: string | null, action: string, entityType?: string, entityId?: string, metadata?: unknown) {
    this.store.db.prepare('INSERT INTO audit_logs (id,user_id,action,entity_type,entity_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?)').run(crypto.randomUUID(), userId, action, entityType || null, entityId || null, metadata ? JSON.stringify(metadata) : null, this.store.now());
  }
}
