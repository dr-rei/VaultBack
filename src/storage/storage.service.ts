import { AsyncLocalStorage } from 'node:async_hooks';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Client } from 'basic-ftp';
import { DeleteObjectsCommand, GetObjectCommand, GetObjectLockConfigurationCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline, finished } from 'node:stream/promises';
import { DatabaseService } from '../database/database.service';
import { StorageTarget, StorageType } from '../types';
import { ensureDirectory, isWithin } from '../backup/backup.utils';
import { RealtimeService } from '../system/realtime.service';
import { DeleteRequest, resolveDelete, storageReferences } from '../backup/delete-references';

export type StorageDownloadProgress = (progress: { bytesDownloaded: number; totalBytes?: number }) => void;

class DownloadLimitTransform extends Transform {
  private bytes = 0;
  constructor(private readonly limit: number, private readonly progress?: StorageDownloadProgress, private readonly totalBytes?: number) { super(); }
  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void) {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) { callback(new BadRequestException(`Backup download exceeds the available temporary-storage limit (${this.limit} bytes)`)); return; }
    this.progress?.({ bytesDownloaded: this.bytes, totalBytes: this.totalBytes });
    callback(null, chunk);
  }
}

const stableJson = (value: Record<string, unknown>) => JSON.stringify(Object.keys(value).sort().map(key => [key, value[key]]));

@Injectable()
export class StorageService {
  private readonly operationSignal = new AsyncLocalStorage<AbortSignal>();

  private activeDownloads = 0;
  private readonly downloadWaiters: Array<() => void> = [];
  constructor(private readonly store: DatabaseService, private readonly realtime: RealtimeService) {}

  listPage(input: any = {}) {
    this.store.assertEncryptionHealthy(); const page = Math.max(1, Number.parseInt(String(input.page || '1'), 10) || 1); const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(input.pageSize || '25'), 10) || 25)); const offset = (page - 1) * pageSize; const search = String(input.search || '').trim().toLowerCase(); const where = search ? `WHERE archived_at IS NULL AND LOWER(COALESCE(name,'') || ' ' || COALESCE(type,'')) LIKE ?` : 'WHERE archived_at IS NULL'; const params = search ? [`%${search}%`] : []; const total = Number((this.store.db.prepare(`SELECT COUNT(*) as count FROM storage_targets ${where}`).get(...params) as any)?.count || 0); const rows = this.store.db.prepare(`SELECT * FROM storage_targets ${where} ORDER BY name LIMIT ? OFFSET ?`).all(...params, pageSize, offset) as any[]; const items = rows.map(row => ({ id: row.id, name: row.name, type: row.type, config: this.redact(this.store.decrypt(row.config_enc)), createdAt: row.created_at })); return { items, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
  }

  list() {
    this.store.assertEncryptionHealthy();
    const rows = this.store.db.prepare('SELECT * FROM storage_targets WHERE archived_at IS NULL ORDER BY name').all() as any[];
    return rows.map(row => ({ id: row.id, name: row.name, type: row.type, config: this.redact(this.store.decrypt(row.config_enc)), createdAt: row.created_at }));
  }

  get(id: string): StorageTarget {
    this.store.assertEncryptionHealthy();
    const row = this.store.db.prepare('SELECT * FROM storage_targets WHERE id = ?').get(id) as any;
    if (!row) throw new BadRequestException('Storage target not found');
    return { id: row.id, name: row.name, type: row.type, config: this.store.decrypt(row.config_enc), createdAt: row.created_at } as StorageTarget;
  }

  save(input: Partial<StorageTarget> & { config?: Record<string, unknown> }) {
    this.store.assertEncryptionHealthy();
    if (!input.name || !input.type || !input.config) throw new BadRequestException('Name, type and configuration are required');
    const allowed: StorageType[] = ['local', 'ftp', 'webdav', 'google-drive', 'onedrive', 's3'];
    if (!allowed.includes(input.type as StorageType)) throw new BadRequestException('Unsupported storage type');
    const id = input.id || crypto.randomUUID();
    const now = this.store.now();
    const oldRow = input.id ? this.store.db.prepare('SELECT type,config_enc,archived_at FROM storage_targets WHERE id=?').get(input.id) as any : undefined;
    if (oldRow?.archived_at) throw new BadRequestException('Archived storage targets cannot be edited');
    const oldType = oldRow?.type;
    const oldConfig = oldRow?.config_enc ? this.store.decrypt<Record<string, unknown>>(oldRow.config_enc) : {};
    const config = { ...(input.config || {}) } as Record<string, unknown>;
    for (const secret of ['password', 'token', 'accessToken', 'refreshToken', 'clientSecret', 'webhookToken', 'botToken', 'accessKeyId', 'secretAccessKey']) {
      if ((!Object.prototype.hasOwnProperty.call(config, secret) || String(config[secret] || '').trim() === '') && Object.prototype.hasOwnProperty.call(oldConfig, secret)) config[secret] = oldConfig[secret];
    }
    const encoded = this.store.encrypt(config);
    this.store.db.prepare(`INSERT INTO storage_targets (id, name, type, config_enc, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, config_enc=excluded.config_enc`).run(id, input.name, input.type, encoded, now);
    // A health result (and the immutability label derived from it) describes the configuration that was checked; drop it when that configuration changes.
    if (oldRow && (oldType !== input.type || stableJson(oldConfig) !== stableJson(config))) this.store.db.prepare('DELETE FROM storage_health WHERE target_id=?').run(id);
    return this.list().find(item => item.id === id);
  }

  references(id: string) { return storageReferences(this.store, id); }

  /**
   * Refuses while schedules or active work use the target. When only run history references it, the target is archived after the
   * typed name: hidden and unusable for new schedules, but its encrypted configuration is kept so recorded runs stay downloadable.
   */
  delete(id: string, request: DeleteRequest = {}) {
    const references = storageReferences(this.store, id); const outcome = resolveDelete(references, request);
    if (outcome === 'delete') this.store.db.transaction(() => { this.store.db.prepare('DELETE FROM storage_health WHERE target_id=?').run(id); this.store.db.prepare('DELETE FROM storage_targets WHERE id = ?').run(id); });
    if (outcome === 'archive') this.store.db.prepare('UPDATE storage_targets SET archived_at=? WHERE id=?').run(this.store.now(), id);
    return { ok: true, archived: outcome !== 'delete', name: references.name, references };
  }

  // Every adapter checks the stored copy before returning: at least its size,
  // and a checksum where the provider exposes or enforces one. A mismatch
  // throws, so the caller never records a short or corrupt write as success.
  async upload(target: StorageTarget, localFile: string, filename: string, folder = '', signal?: AbortSignal): Promise<{location:string;remoteCheck:string}> {
    if (signal) return this.operationSignal.run(signal, () => this.upload(target,localFile,filename,folder));
    this.operationSignal.getStore()?.throwIfAborted();
    this.validateFilename(filename); this.validateFolder(folder);
    switch (target.type) {
      case 'local': return this.uploadLocal(target, localFile, filename, folder);
      case 'ftp': return this.uploadFtp(target, localFile, filename, folder);
      case 'webdav': return this.uploadWebdav(target, localFile, filename, folder);
      case 'google-drive': return this.uploadGoogleDrive(target, localFile, filename, folder);
      case 'onedrive': return this.uploadOneDrive(target, localFile, filename, folder);
      case 's3': return this.uploadS3(target, localFile, filename, folder);
      default: throw new Error(`Storage adapter not implemented: ${target.type}`);
    }
  }

  async download(target: StorageTarget, filename: string, location?: string, folder = '', progress?: StorageDownloadProgress) {
    this.validateFilename(filename); this.validateFolder(folder);
    if (target.type === 'local') {
      const directory = this.localDir(target);
      const file = path.resolve(directory, folder, filename);
      if (!isWithin(directory, file) || !fs.existsSync(file)) throw new BadRequestException('Backup file is no longer available in local storage');
      return { path: file, cleanup: false };
    }

    const release = await this.acquireDownloadSlot();
    let tempDir = '';
    let output = '';
    try {
      const maxBytes = this.downloadLimitBytes();
      tempDir = fs.mkdtempSync(path.join(this.store.dataDir, 'tmp', 'download-'));
      output = path.join(tempDir, filename);
      if (target.type === 'ftp') await this.downloadFtp(target, filename, output, folder, progress, maxBytes);
      else if (target.type === 'webdav') await this.downloadWebdav(target, filename, output, folder, progress, maxBytes);
      else if (target.type === 'google-drive') await this.downloadGoogleDrive(target, filename, location, output, progress, maxBytes);
      else if (target.type === 'onedrive') await this.downloadOneDrive(target, filename, location, output, folder, progress, maxBytes);
      else if (target.type === 's3') await this.downloadS3(target, filename, location, output, folder, progress, maxBytes);
      else throw new BadRequestException(`Download is not supported for ${target.type}`);
      return { path: output, cleanup: true };
    } catch (error) {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      throw error;
    } finally { release(); }
  }

  private async acquireDownloadSlot() {
    if (this.activeDownloads < 3) { this.activeDownloads += 1; return () => this.releaseDownloadSlot(); }
    await new Promise<void>(resolve => this.downloadWaiters.push(resolve));
    return () => this.releaseDownloadSlot();
  }
  private releaseDownloadSlot() { const next = this.downloadWaiters.shift(); if (next) next(); else this.activeDownloads = Math.max(0, this.activeDownloads - 1); }
  private downloadLimitBytes() {
    const stat = (fs as any).statfsSync(this.store.dataDir);
    const free = Number(stat.bavail) * Number(stat.bsize);
    const reserve = Math.max(128 * 1024 * 1024, Math.floor(free * 0.05));
    const perTransfer = Math.floor((free - reserve) / 3);
    if (!Number.isFinite(perTransfer) || perTransfer < 1024 * 1024) throw new BadRequestException('Not enough free temporary storage to safely stage a backup download');
    return Math.min(64 * 1024 * 1024 * 1024, perTransfer);
  }
  private boundedWriter(output: string, maxBytes: number, progress?: StorageDownloadProgress, totalBytes?: number) {
    const limiter = new DownloadLimitTransform(maxBytes, progress, totalBytes);
    const writing = pipeline(limiter, fs.createWriteStream(output, { mode: 0o600 }));
    return { limiter, writing };
  }

  async isAvailable(target: StorageTarget, filename: string, location?: string, folder = '') {
    this.validateFilename(filename); this.validateFolder(folder);
    if (target.type === 'local') {
      const directory = this.localDir(target);
      const file = path.resolve(directory, folder, filename);
      return isWithin(directory, file) && fs.existsSync(file);
    }
    if (target.type === 'ftp') {
      const client = new Client(30000);
      try {
        await client.access(this.ftpConfig(target));
        await client.size(this.ftpRemotePath(target, filename, folder));
        return true;
      } catch (error) {
        if (this.isMissingRemote(error)) return false;
        throw error;
      } finally { client.close(); }
    }
    if (target.type === 'webdav') {
      const base = String((target.config as any).url).replace(/\/$/, '');
      let response = await this.webdavRequest(target, this.webdavPath(base, folder, filename), { method: 'HEAD', headers: this.webdavHeaders(target) });
      if ([405, 501].includes(response.status)) response = await this.webdavRequest(target, this.webdavPath(base, folder, filename), { method: 'PROPFIND', headers: { ...this.webdavHeaders(target), Depth: '0' } });
      if ([404, 410].includes(response.status)) return false;
      if (response.status < 200 || response.status >= 300) throw new BadRequestException(`WebDAV availability check returned ${response.status}`);
      return true;
    }
    if (target.type === 'google-drive') {
      const id = String(location || '').replace(/^gdrive:\/\//, '');
      if (!id || id === String(location)) return false;
      const response = await this.googleDriveFetch(target, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,trashed`);
      if ([404, 410].includes(response.status)) return false;
      if (!response.ok) throw new Error(`Google Drive availability check returned ${response.status}`);
      const result = await response.json() as any;
      return result.trashed !== true;
    }
    if (target.type === 'onedrive') {
      const c = target.config as any;
      const id = String(location || '').replace(/^onedrive:\/\//, '');
      const remotePath = [String(c.remotePath || '').replace(/^\/+|\/+$/g, ''), folder, filename].filter(Boolean).join('/');
      const url = id && id !== String(location)
        ? `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(id)}?$select=id,file`
        : `https://graph.microsoft.com/v1.0/me/drive/${this.graphPath(remotePath)}?$select=id,file`;
      const response = await this.oneDriveFetch(target, url);
      if ([404, 410].includes(response.status)) return false;
      if (!response.ok) throw new Error(`OneDrive availability check returned ${response.status}`);
      const result = await response.json() as any;
      return Boolean(result.file || result.id);
    }
    if (target.type === 's3') {
      try { await this.s3Client(target).send(new HeadObjectCommand({ Bucket: this.s3Bucket(target), Key: this.s3Key(target, filename, folder, location) })); return true; }
      catch (error) { if (this.isMissingRemote(error)) return false; throw error; }
    }
    return false;
  }

  /** Why retention must not delete from this target, or null when it may. */
  retentionBlockedReason(target: StorageTarget): string | null {
    if (target.type === 's3' && Boolean((target.config as any).objectLockRequired)) return 'S3 Object Lock (COMPLIANCE) protects this target, so VaultBack does not delete backups from it.';
    return null;
  }

  /**
   * Deletes one recorded backup artifact. Resolves 'missing' when the provider
   * reports it is already gone; throws on any other failure, including an
   * abort before the provider acknowledged the deletion.
   */
  async removeArtifact(target: StorageTarget, filename: string, folder = '', location?: string, signal?: AbortSignal): Promise<'removed' | 'missing'> {
    if (signal) return this.operationSignal.run(signal, () => this.removeArtifact(target, filename, folder, location));
    this.operationSignal.getStore()?.throwIfAborted();
    this.validateFilename(filename); this.validateFolder(folder);
    const blocked = this.retentionBlockedReason(target); if (blocked) throw new BadRequestException(blocked);
    if (target.type === 'local') {
      const directory = this.localDir(target); const file = path.resolve(directory, folder, filename);
      if (!isWithin(directory, file)) throw new BadRequestException('Invalid backup filename');
      if (!fs.existsSync(file)) return 'missing';
      fs.rmSync(file, { force: true }); return 'removed';
    }
    if (target.type === 'ftp') return this.removeFtp(target, filename, folder);
    if (target.type === 'webdav') {
      const base = String((target.config as any).url).replace(/\/$/, '');
      let response: { status: number };
      try { response = await this.webdavRequest(target, this.webdavPath(base, folder, filename), { method: 'DELETE', headers: this.webdavHeaders(target) }); } catch (error) { if (this.isMissingRemote(error)) return 'missing'; throw error; }
      if ([404, 410].includes(response.status)) return 'missing';
      if (response.status < 200 || response.status >= 300) throw new BadRequestException(`WebDAV could not delete an old backup (${response.status})`);
      return 'removed';
    }
    if (target.type === 'google-drive') {
      const id = String(location || '').replace(/^gdrive:\/\//, '');
      if (!id || id === String(location)) throw new Error(`Google Drive file ID was not recorded for ${filename}; it was not deleted`);
      const response = await this.googleDriveFetch(target, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if ([404, 410].includes(response.status)) return 'missing';
      if (!response.ok) throw new Error(`Google Drive could not delete an old backup (${response.status})`);
      return 'removed';
    }
    if (target.type === 'onedrive') {
      const c = target.config as any; const id = String(location || '').replace(/^onedrive:\/\//, '');
      const remotePath = [String(c.remotePath || '').replace(/^\/+|\/+$/g, ''), folder, filename].filter(Boolean).join('/');
      const url = id && id !== String(location) ? `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(id)}` : `https://graph.microsoft.com/v1.0/me/drive/${this.graphPath(remotePath)}`;
      const response = await this.oneDriveFetch(target, url, { method: 'DELETE' });
      if ([404, 410].includes(response.status)) return 'missing';
      if (!response.ok) throw new Error(`OneDrive could not delete an old backup (${response.status})`);
      return 'removed';
    }
    if (target.type === 's3') {
      const deletion = await this.s3Client(target).send(new DeleteObjectsCommand({ Bucket: this.s3Bucket(target), Delete: { Objects: [{ Key: this.s3Key(target, filename, folder, location) }], Quiet: true } }), { abortSignal: this.operationSignal.getStore() });
      if (deletion.Errors?.length) throw new Error('S3 did not acknowledge retention deletion');
      return 'removed';
    }
    throw new Error(`Storage adapter not implemented: ${target.type}`);
  }

  async test(target: StorageTarget) {
    if (target.type === 'local') { ensureDirectory(this.localDir(target)); return { ok: true, message: 'Local directory is writable' }; }
    if (target.type === 'ftp') { const client = new Client(10000); try { await client.access(this.ftpConfig(target)); return { ok: true, message: 'FTP connection succeeded' }; } finally { client.close(); } }
    if (target.type === 'webdav') {
      const response = await this.webdavRequest(target, String(target.config.url), {
        method: 'PROPFIND',
        headers: { ...this.webdavHeaders(target), Depth: '0', 'Content-Type': 'application/xml' },
        body: '<?xml version="1.0"?><propfind xmlns="DAV:"><allprop/></propfind>'
      });
      if (response.status < 200 || response.status >= 300) throw new BadRequestException(`WebDAV returned ${response.status}. Check the Synology URL, shared-folder path, and account permissions.`);
      return { ok: true, message: 'WebDAV connection succeeded' };
    }
    const c = target.config as any;
    if (target.type === 'google-drive' && !c.accessToken && !(c.refreshToken && c.clientId && c.clientSecret)) throw new Error('Google Drive needs an access token or refresh-token OAuth credentials');
    if (target.type === 'onedrive' && !c.accessToken && !(c.refreshToken && c.clientId && c.clientSecret)) throw new Error('OneDrive needs an access token or refresh-token OAuth credentials');
    if (target.type === 's3') return this.testS3(target);
    return { ok: true, message: 'Cloud credentials are configured; a live upload will verify them' };
  }

  async health(target: StorageTarget) {
    const started = Date.now();
    try {
      const result = await this.test(target);
      const checkedAt = this.store.now();
      let freeBytes: number | null = null;
      if (target.type === 'local') {
        const stat = (fs as any).statfsSync(this.localDir(target));
        freeBytes = Number(stat.bavail) * Number(stat.bsize);
      }
      const health = { targetId: target.id, status: 'healthy', message: result.message, latencyMs: Date.now() - started, checkedAt, freeBytes };
      this.store.db.prepare(`INSERT INTO storage_health (target_id,status,message,latency_ms,checked_at,free_bytes) VALUES (?,?,?,?,?,?) ON CONFLICT(target_id) DO UPDATE SET status=excluded.status,message=excluded.message,latency_ms=excluded.latency_ms,checked_at=excluded.checked_at,free_bytes=excluded.free_bytes`).run(target.id, health.status, health.message, health.latencyMs, health.checkedAt, health.freeBytes);
        this.realtime.publish('storage_health', this.healthSummary());
        return health;
    } catch (error: any) {
      const health = { targetId: target.id, status: 'unavailable', message: String(error?.message || error).slice(0, 500), latencyMs: Date.now() - started, checkedAt: this.store.now(), freeBytes: null };
      this.store.db.prepare(`INSERT INTO storage_health (target_id,status,message,latency_ms,checked_at,free_bytes) VALUES (?,?,?,?,?,?) ON CONFLICT(target_id) DO UPDATE SET status=excluded.status,message=excluded.message,latency_ms=excluded.latency_ms,checked_at=excluded.checked_at,free_bytes=excluded.free_bytes`).run(target.id, health.status, health.message, health.latencyMs, health.checkedAt, health.freeBytes);
        this.realtime.publish('storage_health', this.healthSummary());
        throw error;
    }
  }

  healthSummary() {
    return this.store.db.prepare(`SELECT h.target_id as targetId,s.name,h.status,h.message,h.latency_ms as latencyMs,h.checked_at as checkedAt,h.free_bytes as freeBytes FROM storage_health h JOIN storage_targets s ON s.id=h.target_id WHERE s.archived_at IS NULL ORDER BY s.name`).all();
  }

  immutabilityStatus(targetId: string) {
    const target = this.get(targetId);
    const c = target.config as any;
    const health = this.store.db.prepare('SELECT status,message FROM storage_health WHERE target_id=?').get(targetId) as any;
    const verified = target.type === 's3' && Boolean(c.objectLockRequired) && health?.status === 'healthy' && /Object Lock is enabled/i.test(String(health.message || ''));
    return { providerEnforced: verified, configured: target.type === 's3' && Boolean(c.objectLockRequired), provider: target.type === 's3' ? 'S3 Object Lock' : null, message: verified ? 'S3 Object Lock is enabled and was verified by the last health check.' : target.type === 's3' && c.objectLockRequired ? 'Object Lock is configured but has not been verified successfully.' : 'This storage provider does not expose provider-enforced WORM retention through VaultBack.' };
  }

  private validateFilename(filename: string) { if (!filename || path.basename(filename) !== filename || /[\\/\0]/.test(filename)) throw new BadRequestException('Invalid backup filename'); }
  private validateFolder(folder: string) { if (folder && (folder === '.' || folder === '..' || path.basename(folder) !== folder || /[\\/\0]/.test(folder))) throw new BadRequestException('Invalid schedule backup folder'); }
  private isMissingRemote(error: unknown) { const source = error as any; const code = String(source?.code || '').toUpperCase(); const message = String(source?.message || error || ''); return ['ENOENT', 'ENOTFOUND', 'NOTFOUND', 'NOSUCHKEY', '404', '410'].includes(code) || /(?:\b404\b|\b410\b|no such file|not found|does not exist|cannot find)/i.test(message); }
  private async removeFtp(target: StorageTarget, filename: string, folder: string): Promise<'removed' | 'missing'> {
    const client = new Client(30000);
    const signal = this.operationSignal.getStore(); const abort = () => client.close();
    signal?.addEventListener('abort',abort,{once:true});
    try {
      signal?.throwIfAborted();
      await client.access(this.ftpConfig(target));
      try { await client.remove(this.ftpRemotePath(target, filename, folder)); return 'removed'; } catch (error) { if (this.isMissingRemote(error)) return 'missing'; throw error; }
    } finally { signal?.removeEventListener('abort',abort); client.close(); }
  }
  private s3Config(target: StorageTarget) { const c = target.config as any; const bucket = String(c.bucket || '').trim(); const region = String(c.region || 'us-east-1').trim(); const accessKeyId = String(c.accessKeyId || '').trim(); const secretAccessKey = String(c.secretAccessKey || '').trim(); if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new BadRequestException('Enter a valid S3 bucket name'); if (!accessKeyId || !secretAccessKey) throw new BadRequestException('S3 access key and secret key are required'); let endpoint: string | undefined; if (c.endpoint) { try { const parsed = new URL(String(c.endpoint)); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); endpoint = parsed.toString().replace(/\/$/, ''); } catch { throw new BadRequestException('S3 endpoint must be a valid http:// or https:// URL'); } } return { bucket, region, accessKeyId, secretAccessKey, endpoint, forcePathStyle: Boolean(c.forcePathStyle), prefix: String(c.prefix || '').replace(/^\/+|\/+$/g, ''), objectLockRequired: Boolean(c.objectLockRequired), retentionDays: Math.max(1, Math.min(3650, Number(c.retentionDays || 30))) }; }
  private s3Client(target: StorageTarget) { const c = this.s3Config(target); return new S3Client({ region: c.region, endpoint: c.endpoint, forcePathStyle: c.forcePathStyle, credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } }); }
  private s3Bucket(target: StorageTarget) { return this.s3Config(target).bucket; }
  private s3Key(target: StorageTarget, filename: string, folder = '', location?: string) { const raw = String(location || '').replace(/^s3:\/\/[^/]+\/?/, ''); if (raw && raw !== String(location)) return raw; const c = this.s3Config(target); return [c.prefix, folder, filename].filter(Boolean).join('/'); }
  private async testS3(target: StorageTarget) { const config = this.s3Config(target); const client = this.s3Client(target); await client.send(new HeadBucketCommand({ Bucket: config.bucket })); if (config.objectLockRequired) { if (config.retentionDays < 1) throw new BadRequestException('Object Lock retention must be at least one day'); const result = await client.send(new GetObjectLockConfigurationCommand({ Bucket: config.bucket })); if (result.ObjectLockConfiguration?.ObjectLockEnabled !== 'Enabled') throw new BadRequestException('S3 Object Lock is required but is not enabled on this bucket. Object Lock must be enabled when the bucket is created; it cannot be added later.'); return { ok: true, immutable: true, message: `S3 connection succeeded; Object Lock is enabled with ${config.retentionDays}-day COMPLIANCE retention.` }; } return { ok: true, immutable: false, message: 'S3 connection succeeded, but Object Lock is not enabled; retention rotation can delete old objects.' }; }
  private async uploadS3(target: StorageTarget, localFile: string, filename: string, folder: string) { const config = this.s3Config(target); const input: any = { Bucket: config.bucket, Key: this.s3Key(target, filename, folder), ContentType: 'application/octet-stream' }; if (config.objectLockRequired) { input.ObjectLockMode = 'COMPLIANCE'; input.ObjectLockRetainUntilDate = new Date(Date.now() + config.retentionDays * 86400000); } input.ContentMD5 = await this.fileDigest(localFile, 'md5', 'base64'); this.operationSignal.getStore()?.throwIfAborted(); input.Body = fs.createReadStream(localFile); const client = this.s3Client(target); try { await client.send(new PutObjectCommand(input), {abortSignal:this.operationSignal.getStore()}); } finally { input.Body.destroy(); await finished(input.Body).catch(() => undefined); } const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: input.Key }), {abortSignal:this.operationSignal.getStore()}); this.assertRemoteSize(target, filename, fs.statSync(localFile).size, head.ContentLength); return { location: `s3://${config.bucket}/${input.Key}`, remoteCheck: 'Content-MD5 checked by the provider on upload; remote size matched' }; }
  private async downloadS3(target: StorageTarget, filename: string, location: string | undefined, output: string, folder: string, progress: StorageDownloadProgress | undefined, maxBytes: number) { const config = this.s3Config(target); const result: any = await this.s3Client(target).send(new GetObjectCommand({ Bucket: config.bucket, Key: this.s3Key(target, filename, folder, location) })); if (!result.Body) throw new BadRequestException(`S3 returned no content for ${filename}`); const totalBytes = Number(result.ContentLength || 0) || undefined; if (totalBytes && totalBytes > maxBytes) throw new BadRequestException(`Backup download size ${totalBytes} exceeds available temporary storage`); const source: any = result.Body; await pipeline(source, new DownloadLimitTransform(maxBytes, progress, totalBytes), fs.createWriteStream(output, { mode: 0o600 })); progress?.({ bytesDownloaded: Number(totalBytes || fs.statSync(output).size), totalBytes }); }
  private async uploadLocal(target: StorageTarget, localFile: string, filename: string, folder: string) { const dir = path.resolve(this.localDir(target), folder); if (!isWithin(this.localDir(target), dir)) throw new BadRequestException('Invalid local schedule backup folder'); ensureDirectory(dir); const destination = path.join(dir, filename); try { fs.copyFileSync(localFile, destination); } catch (error: any) { if (error?.code === 'ENOENT') throw new BadRequestException('The temporary backup file is no longer available to upload'); throw error; } this.assertRemoteSize(target, filename, fs.statSync(localFile).size, fs.statSync(destination).size); if (await this.fileDigest(localFile, 'sha256', 'hex') !== await this.fileDigest(destination, 'sha256', 'hex')) throw this.remoteCopyError(target, filename, 'its SHA-256 differs from the local artifact'); return { location: destination, remoteCheck: 'size and SHA-256 matched the local artifact' }; }
  private localDir(target: StorageTarget) { const requested = String(target.config.path || ''); if (!requested) throw new Error('Local storage path is required'); const root = path.resolve(this.store.dataDir, 'backups'); const dir = path.resolve(requested); if (process.env.ALLOW_ANY_LOCAL_PATH !== 'true' && !isWithin(root, dir)) throw new Error(`Local paths must be inside ${root}`); return dir; }
  private ftpConfig(target: StorageTarget) { const c = target.config as any; return { host: String(c.host), port: Number(c.port || 21), user: String(c.username), password: String(c.password), secure: Boolean(c.secure) }; }
  private ftpRemoteDirectory(target: StorageTarget, folder = '') { const base = String((target.config as any).remotePath || '').replace(/\\/g, '/').replace(/\/$/, ''); return `${base}/${folder}`.replace(/\/+/g, '/') || '/'; }
  private ftpRemotePath(target: StorageTarget, filename: string, folder = '') { return `${this.ftpRemoteDirectory(target, folder).replace(/\/$/, '')}/${filename}`.replace(/^\//, '/'); }
  private async uploadFtp(target: StorageTarget, localFile: string, filename: string, folder: string) { const c = new Client(30000); const signal = this.operationSignal.getStore(); const abort = () => c.close(); signal?.addEventListener('abort',abort,{once:true}); try { signal?.throwIfAborted(); await c.access(this.ftpConfig(target)); const remote = this.ftpRemotePath(target, filename, folder); if (folder) { await c.ensureDir(this.ftpRemoteDirectory(target, folder)); await c.uploadFrom(localFile, filename); } else await c.uploadFrom(localFile, remote); this.assertRemoteSize(target, filename, fs.statSync(localFile).size, await c.size(folder ? filename : remote)); return { location: `ftp://${(target.config as any).host}${remote}`, remoteCheck: 'remote size matched (FTP does not report a checksum)' }; } finally { signal?.removeEventListener('abort',abort); c.close(); } }
  private async downloadFtp(target: StorageTarget, filename: string, output: string, folder: string, progress: StorageDownloadProgress | undefined, maxBytes: number) { const c = new Client(30000); const signal = this.operationSignal.getStore(); const abort = () => c.close(); signal?.addEventListener('abort',abort,{once:true}); try { signal?.throwIfAborted(); await c.access(this.ftpConfig(target)); const remote = this.ftpRemotePath(target, filename, folder); let totalBytes: number | undefined; try { totalBytes = await c.size(remote); } catch {} if (totalBytes && totalBytes > maxBytes) throw new BadRequestException(`Backup download size ${totalBytes} exceeds available temporary storage`); const { limiter, writing } = this.boundedWriter(output, maxBytes, progress, totalBytes); if (progress) c.trackProgress(info => progress({ bytesDownloaded: Number(info.bytesOverall || info.bytes || 0), totalBytes })); try { await Promise.all([c.downloadTo(limiter, remote), writing]); } catch (error) { limiter.destroy(error as Error); throw error; } if (progress) progress({ bytesDownloaded: totalBytes || Number(fs.statSync(output).size), totalBytes }); } finally { c.trackProgress(); c.close(); } }
  private webdavHeaders(target: StorageTarget) { const c = target.config as any; const token = c.token ? `Bearer ${c.token}` : `Basic ${Buffer.from(`${c.username || ''}:${c.password || ''}`).toString('base64')}`; return { Authorization: token }; }
  private webdavUrl(target: StorageTarget, rawUrl: string) {
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { throw new BadRequestException('Enter a valid WebDAV URL, for example https://nas.example.com:5006/backups'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new BadRequestException('WebDAV URL must use http:// or https://');
    if (parsed.username || parsed.password) throw new BadRequestException('Do not put WebDAV credentials in the URL; use the username and password fields.');
    return parsed;
  }
  private async webdavRequest(target: StorageTarget, rawUrl: string, options: { method: string; headers?: Record<string, string>; body?: string | fs.ReadStream; output?: string; progress?: StorageDownloadProgress; maxBytes?: number }) {
    const parsed = this.webdavUrl(target, rawUrl);
    const config = target.config as any;
    const transport = parsed.protocol === 'https:' ? https : http;
    const headers = { ...(options.headers || {}) } as Record<string, string>;
    if (options.body && typeof options.body !== 'string') headers['Content-Length'] = String(fs.statSync((options.body as any).path).size);
    if (typeof options.body === 'string') headers['Content-Length'] = String(Buffer.byteLength(options.body));
    try {
      return await new Promise<{ status: number; body?: Buffer }>((resolve, reject) => {
        this.operationSignal.getStore()?.throwIfAborted();
        const request = transport.request({
          signal: this.operationSignal.getStore(),
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || undefined,
          path: `${parsed.pathname || '/'}${parsed.search}`,
          method: options.method,
          headers,
          timeout: 15000,
          ...(parsed.protocol === 'https:' ? { rejectUnauthorized: !Boolean(config.allowSelfSigned) } : {})
        }, response => {
          const status = response.statusCode || 0;
          if (options.output) {
            const totalBytes = Number(response.headers['content-length'] || 0) || undefined;
            if (totalBytes && options.maxBytes && totalBytes > options.maxBytes) { response.destroy(); reject(new BadRequestException(`Backup download size ${totalBytes} exceeds available temporary storage`)); return; }
            const { limiter, writing } = this.boundedWriter(options.output, options.maxBytes || Number.MAX_SAFE_INTEGER, options.progress, totalBytes);
            void Promise.all([pipeline(response, limiter), writing]).then(() => { options.progress?.({ bytesDownloaded: Number(totalBytes || fs.statSync(options.output!).size), totalBytes }); resolve({ status }); }, reject);
            return;
          }
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          response.once('end', () => resolve({ status, body: Buffer.concat(chunks) }));
          response.once('error', reject);
        });
        request.once('timeout', () => request.destroy(new Error('The WebDAV request timed out.')));
        request.once('error', reject);
        if (!options.body) request.end();
        else if (typeof options.body === 'string') request.end(options.body);
        else options.body.pipe(request);
      });
    } catch (error) {
      throw this.webdavConnectionError(error, parsed, Boolean(config.allowSelfSigned));
    } finally {
      if (options.body && typeof options.body !== 'string') { options.body.destroy(); await finished(options.body).catch(() => undefined); }
    }
  }
  private webdavConnectionError(error: unknown, parsed: URL, allowSelfSigned: boolean) {
    const source = (error as any)?.cause || error as any;
    const code = String(source?.code || '').trim();
    const host = `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
    if (['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(code)) {
      return new BadRequestException(`Synology HTTPS certificate could not be verified for ${host}. Use the NAS certificate hostname, install its CA certificate on the VaultBack host, or enable “Allow self-signed certificate” for this target${allowSelfSigned ? '' : ' (only for a trusted private network)'}.`);
    }
    if (code === 'ECONNREFUSED') return new BadRequestException(`VaultBack could not connect to Synology at ${host}. Check that WebDAV Server is enabled and the port is correct.`);
    if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return new BadRequestException(`Synology at ${host} did not respond. Check the NAS firewall, network route, and WebDAV port.`);
    if (code === 'ENOTFOUND') return new BadRequestException(`VaultBack could not resolve the WebDAV host ${parsed.hostname}. Check the hostname or DNS settings.`);
    const detail = String(source?.message || (error as any)?.message || 'Unknown network error').replace(/\s+/g, ' ').slice(0, 240);
    return new BadRequestException(`Could not reach WebDAV at ${host}. Check the URL, port, Synology WebDAV service, firewall, and HTTPS certificate${detail ? `: ${detail}` : '.'}`);
  }
  private webdavPath(base: string, ...segments: string[]) { return [base.replace(/\/$/, ''), ...segments.filter(Boolean).map(segment => encodeURIComponent(segment))].join('/'); }
  private async ensureWebdavFolder(target: StorageTarget, base: string, folder: string) { if (!folder) return; const response = await this.webdavRequest(target, this.webdavPath(base, folder), { method: 'MKCOL', headers: this.webdavHeaders(target) }); if ((response.status < 200 || response.status >= 300) && response.status !== 405) throw new BadRequestException(`WebDAV could not create the schedule folder (${response.status})`); }
  private async uploadWebdav(target: StorageTarget, localFile: string, filename: string, folder: string) { const c = target.config as any; const base = String(c.url).replace(/\/$/, ''); await this.ensureWebdavFolder(target, base, folder); const response = await this.webdavRequest(target, this.webdavPath(base, folder, filename), { method: 'PUT', headers: { ...this.webdavHeaders(target), 'Content-Type': 'application/octet-stream' }, body: fs.createReadStream(localFile) }); if (response.status < 200 || response.status >= 300) throw new BadRequestException(`WebDAV upload returned ${response.status}`); const properties = await this.webdavRequest(target, this.webdavPath(base, folder, filename), { method: 'PROPFIND', headers: { ...this.webdavHeaders(target), Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/></d:prop></d:propfind>' }); const reported = /<(?:[A-Za-z0-9_-]+:)?getcontentlength[^>]*>\s*(\d+)\s*</i.exec(properties.body?.toString('utf8') || ''); if (properties.status < 200 || properties.status >= 300 || !reported) throw this.remoteCopyError(target, filename, `the server did not report its size (PROPFIND returned ${properties.status})`); this.assertRemoteSize(target, filename, fs.statSync(localFile).size, Number(reported[1])); return { location: this.webdavPath(base, folder, filename), remoteCheck: 'remote size matched (WebDAV does not report a checksum)' }; }
  private async downloadWebdav(target: StorageTarget, filename: string, output: string, folder: string, progress: StorageDownloadProgress | undefined, maxBytes: number) { const c = target.config as any; const base = String(c.url).replace(/\/$/, ''); const response = await this.webdavRequest(target, this.webdavPath(base, folder, filename), { method: 'GET', headers: this.webdavHeaders(target), output, progress, maxBytes }); if (response.status < 200 || response.status >= 300) { fs.rmSync(output, { force: true }); throw new BadRequestException(`WebDAV download returned ${response.status}`); } }
  private async googleDriveFetch(target: StorageTarget, url: string, init: RequestInit = {}, retry = true) { const c = target.config as any; const headers = { ...(init.headers || {}), Authorization: `Bearer ${await this.accessToken(target, 'google-drive', false)}` }; let response = await fetch(url, { ...init, headers, signal:this.operationSignal.getStore() }); if (response.status === 401 && retry && c.refreshToken) { headers.Authorization = `Bearer ${await this.accessToken(target, 'google-drive', true)}`; response = await fetch(url, { ...init, headers, signal:this.operationSignal.getStore() }); } return response; }
  private driveQueryValue(value: string) { return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }
  private async ensureGoogleDriveFolder(target: StorageTarget, folder: string) { const c = target.config as any; const parent = String(c.folderId || ''); const query = [`name='${this.driveQueryValue(folder)}'`, "mimeType='application/vnd.google-apps.folder'", 'trashed=false', ...(parent ? [`'${this.driveQueryValue(parent)}' in parents`] : [])].join(' and '); const list = await this.googleDriveFetch(target, `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&pageSize=1&fields=files(id)`); if (!list.ok) throw new Error(`Google Drive folder lookup returned ${list.status}`); const files = await list.json() as any; if (files.files?.[0]?.id) return String(files.files[0].id); const response = await this.googleDriveFetch(target, 'https://www.googleapis.com/drive/v3/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: folder, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) }) }); if (!response.ok) throw new Error(`Google Drive folder creation returned ${response.status}`); const created = await response.json() as any; return String(created.id); }
  private async uploadGoogleDrive(target: StorageTarget, localFile: string, filename: string, folder: string) {
    const c = target.config as any; const content = fs.readFileSync(localFile); const send = async (token: string) => {
      const boundary = `vaultback-${crypto.randomUUID()}`; const parent = folder ? await this.ensureGoogleDriveFolder(target, folder) : String(c.folderId || ''); const metadata = JSON.stringify({ name: filename, parents: parent ? [parent] : undefined });
      const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`), content, Buffer.from(`\r\n--${boundary}--`) ]);
      return fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size,md5Checksum', { signal:this.operationSignal.getStore(), method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    };
    let response = await send(await this.accessToken(target, 'google-drive'));
    if (response.status === 401 && c.refreshToken) response = await send(await this.accessToken(target, 'google-drive', true));
    if (!response.ok) throw new Error(`Google Drive upload returned ${response.status}`);
    const result = await response.json() as any; this.assertRemoteSize(target, filename, content.length, result.size);
    if (String(result.md5Checksum || '').toLowerCase() !== crypto.createHash('md5').update(content).digest('hex')) throw this.remoteCopyError(target, filename, 'its MD5 differs from the local artifact or was not reported');
    return { location: `gdrive://${result.id}`, remoteCheck: 'size and MD5 matched the local artifact' };
  }
  private graphPath(value: string) { const parts = String(value || '').split(/[\\/]+/).filter(Boolean).map(part => encodeURIComponent(part)); return parts.length ? `root:/${parts.join('/')}:` : 'root'; }
  private async oneDriveFetch(target: StorageTarget, url: string, init: RequestInit = {}, retry = true) { const c = target.config as any; const headers = { ...(init.headers || {}), Authorization: `Bearer ${await this.accessToken(target, 'onedrive', false)}` }; let response = await fetch(url, { ...init, headers, signal:this.operationSignal.getStore() }); if (response.status === 401 && retry && c.refreshToken) { headers.Authorization = `Bearer ${await this.accessToken(target, 'onedrive', true)}`; response = await fetch(url, { ...init, headers, signal:this.operationSignal.getStore() }); } return response; }
  private async ensureOneDriveFolder(target: StorageTarget, folder: string) { const base = String((target.config as any).remotePath || '').replace(/^\/+|\/+$/g, ''); const endpoint = `https://graph.microsoft.com/v1.0/me/drive/${this.graphPath(base)}/children`; const response = await this.oneDriveFetch(target, endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: folder, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) }); if (!response.ok && response.status !== 409) throw new Error(`OneDrive schedule folder creation returned ${response.status}`); }
  private async uploadOneDrive(target: StorageTarget, localFile: string, filename: string, folder: string) {
    const c = target.config as any; const content = fs.readFileSync(localFile); if (folder) await this.ensureOneDriveFolder(target, folder); const remotePath = [String(c.remotePath || '').replace(/^\/+|\/+$/g, ''), folder, filename].filter(Boolean).join('/');
    const response = await this.oneDriveFetch(target, `https://graph.microsoft.com/v1.0/me/drive/${this.graphPath(remotePath)}/content`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: content });
    if (!response.ok) throw new Error(`OneDrive upload returned ${response.status}`);
    const result = await response.json() as any; this.assertRemoteSize(target, filename, content.length, result.size);
    // Graph reports sha256Hash or sha1Hash on some account types only; compare whichever is present.
    const hashes = result.file?.hashes || {}; const algorithm = hashes.sha256Hash ? 'sha256' : hashes.sha1Hash ? 'sha1' : '';
    if (algorithm && String(hashes[`${algorithm}Hash`]).toLowerCase() !== crypto.createHash(algorithm).update(content).digest('hex')) throw this.remoteCopyError(target, filename, `its ${algorithm.toUpperCase()} differs from the local artifact`);
    return { location: `onedrive://${result.id}`, remoteCheck: algorithm ? `size and ${algorithm === 'sha256' ? 'SHA-256' : 'SHA-1'} matched the local artifact` : 'remote size matched (OneDrive reported no comparable checksum)' };
  }
  private async downloadGoogleDrive(target: StorageTarget, filename: string, location: string | undefined, output: string, progress: StorageDownloadProgress | undefined, maxBytes: number) { const id = String(location || '').replace(/^gdrive:\/\//, ''); if (!id || id === String(location)) throw new BadRequestException(`Google Drive file ID is unavailable for ${filename}`); let response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { headers: { Authorization: `Bearer ${await this.accessToken(target, 'google-drive')}` } }); if (response.status === 401 && (target.config as any).refreshToken) response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { headers: { Authorization: `Bearer ${await this.accessToken(target, 'google-drive', true)}` } }); if (!response.ok) throw new BadRequestException(`Google Drive download returned ${response.status}`); await this.writeResponse(response, output, progress, maxBytes); }
  private async downloadOneDrive(target: StorageTarget, filename: string, location: string | undefined, output: string, folder = '', progress?: StorageDownloadProgress, maxBytes = Number.MAX_SAFE_INTEGER) { const c = target.config as any; const id = String(location || '').replace(/^onedrive:\/\//, ''); const remotePath = [String(c.remotePath || '').replace(/^\/+|\/+$/g, ''), folder, filename].filter(Boolean).join('/'); const url = id && id !== String(location) ? `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(id)}/content` : `https://graph.microsoft.com/v1.0/me/drive/${this.graphPath(remotePath)}/content`; const response = await this.oneDriveFetch(target, url); if (!response.ok) throw new BadRequestException(`OneDrive download returned ${response.status}`); await this.writeResponse(response, output, progress, maxBytes); }
  private async writeResponse(response: Response, output: string, progress: StorageDownloadProgress | undefined, maxBytes: number) { const totalBytes = Number(response.headers.get('content-length') || 0) || undefined; if (totalBytes && totalBytes > maxBytes) throw new BadRequestException(`Backup download size ${totalBytes} exceeds available temporary storage`); const source = response.body ? Readable.fromWeb(response.body as any) : Readable.from([Buffer.from(await response.arrayBuffer())]); await pipeline(source, new DownloadLimitTransform(maxBytes, progress, totalBytes), fs.createWriteStream(output, { mode: 0o600 })); progress?.({ bytesDownloaded: Number(totalBytes || fs.statSync(output).size), totalBytes }); }
  private async accessToken(target: StorageTarget, provider: 'google-drive' | 'onedrive', forceRefresh = false) {
    const c = target.config as any;
    if (c.accessToken && !forceRefresh) return String(c.accessToken);
    if (!c.refreshToken || !c.clientId || !c.clientSecret) throw new Error(`${provider === 'google-drive' ? 'Google Drive' : 'OneDrive'} needs an access token or complete refresh-token OAuth credentials`);
    const tokenUrl = provider === 'google-drive'
      ? 'https://oauth2.googleapis.com/token'
      : `https://login.microsoftonline.com/${encodeURIComponent(String(c.tenantId || 'common'))}/oauth2/v2.0/token`;
    const params = new URLSearchParams({ client_id: String(c.clientId), client_secret: String(c.clientSecret), refresh_token: String(c.refreshToken), grant_type: 'refresh_token' });
    if (provider === 'onedrive') params.set('scope', 'https://graph.microsoft.com/.default offline_access');
    const response = await fetch(tokenUrl, { signal:this.operationSignal.getStore(), method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params });
    if (!response.ok) throw new Error(`${provider === 'google-drive' ? 'Google' : 'Microsoft'} OAuth token refresh returned ${response.status}`);
    const result = await response.json() as any; if (!result.access_token) throw new Error('OAuth provider did not return an access token');
    c.accessToken = result.access_token; if (result.refresh_token) c.refreshToken = result.refresh_token;
    this.store.db.prepare('UPDATE storage_targets SET config_enc=? WHERE id=?').run(this.store.encrypt(c), target.id); target.config = c;
    return String(c.accessToken);
  }
  private remoteCopyError(target: StorageTarget, filename: string, problem: string) { return new Error(`Remote copy check failed on ${target.name || target.type}: ${filename} ${problem}. The remote copy may be incomplete and should be removed.`); }
  private assertRemoteSize(target: StorageTarget, filename: string, expected: number, reported: unknown) { const actual = Number(reported); if (reported === undefined || reported === null || reported === '' || !Number.isFinite(actual)) throw this.remoteCopyError(target, filename, 'has no size reported by the storage provider'); if (actual !== expected) throw this.remoteCopyError(target, filename, `is ${actual} bytes but the local artifact is ${expected} bytes`); }
  private async fileDigest(file: string, algorithm: 'md5' | 'sha256', encoding: crypto.BinaryToTextEncoding) { const hash = crypto.createHash(algorithm); for await (const chunk of fs.createReadStream(file)) { this.operationSignal.getStore()?.throwIfAborted(); hash.update(chunk); } return hash.digest(encoding); }
  private redact(config: Record<string, unknown>) { const copy = { ...config }; for (const key of ['password', 'token', 'accessToken', 'refreshToken', 'clientSecret', 'webhookToken', 'botToken', 'accessKeyId', 'secretAccessKey']) delete copy[key]; return copy; }
}
