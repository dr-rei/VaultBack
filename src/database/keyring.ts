import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Versioned application encryption keys.
 *
 * Every key is a secret string (the original `.encryption-key` / `APP_ENCRYPTION_KEY` format). Its key ID is a
 * fingerprint of the key, so the same key has the same ID wherever it is configured. New ciphertext is written as
 * `v2:<kid>:iv.tag.body`; values written before versioned keys (`iv.tag.body`) still decrypt with the original key.
 * Losing a key loses every value encrypted with it, so keys are only ever added or retired here, never deleted.
 */
export const KEYRING_FILE = '.encryption-keyring.json';
export const LEGACY_KEY_FILE = '.encryption-key';
export const KEY_BACKUP_DIRECTORY = 'key-backups';
export const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;
/** Secrets accepted from export packages and keyring files; generated keys are 64 hex characters. */
export const KEY_SECRET_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
const LEGACY_PATTERN = /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/;
const VERSIONED_PATTERN = /^v2:[0-9a-f]{16}:[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/;

export type KeyStatus = 'active' | 'retired';
export type KeySource = 'file' | 'env' | 'legacy';
export type KeyEntry = { kid: string; secret: string; status: KeyStatus; source: KeySource; createdAt: string | null; retiredAt: string | null };
export type KeyringFileKey = { kid: string; secret: string; status: KeyStatus; createdAt: string | null; retiredAt: string | null };
export type KeyringFile = { format: 'vaultback-keyring'; version: 1; activeKid: string; legacyKid: string | null; legacyRetiredAt?: string | null; keys: KeyringFileKey[] };
export type KeyringMode = 'file' | 'env';

/** The 32-byte AES key for a secret; unchanged from the single-key format. */
export function keyMaterial(secret: string) { return crypto.createHash('sha256').update(secret).digest(); }
export function keyIdFor(secret: string) { return crypto.createHmac('sha256', keyMaterial(secret)).update('vaultback-key-id-v1').digest('hex').slice(0, 16); }
export function generateKeySecret() { return crypto.randomBytes(32).toString('hex'); }

/** True for both the legacy `iv.tag.body` shape and the versioned `v2:<kid>:iv.tag.body` shape. */
export function looksEncrypted(value: unknown): value is string { return typeof value === 'string' && (LEGACY_PATTERN.test(value) || VERSIONED_PATTERN.test(value)); }
/** The key ID a value was written with, or null for the legacy format. */
export function keyIdOf(encoded: string): string | null { return encoded.startsWith('v2:') ? encoded.slice(3, 19) : null; }

export class MissingKeyError extends Error {
  constructor(readonly kid: string) { super(`Encrypted data uses key ${kid}, which is not in the keyring. Restore the keyring or key that contains it.`); }
}

function sealWith(material: Buffer, value: unknown) {
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', material, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}
function openWith<T>(material: Buffer, encoded: string): T {
  const [ivText, tagText, bodyText] = encoded.split('.'); if (!ivText || !tagText || !bodyText) throw new Error('Encrypted configuration is malformed');
  const decipher = crypto.createDecipheriv('aes-256-gcm', material, Buffer.from(ivText, 'base64url')); decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]).toString('utf8')) as T;
}

export class Keyring {
  private readonly byKid = new Map<string, KeyEntry>();
  constructor(keys: KeyEntry[], readonly activeKid: string, readonly legacyKid: string | null, readonly mode: KeyringMode, readonly legacyRetiredAt: string | null = null) {
    for (const key of keys) if (!this.byKid.has(key.kid)) this.byKid.set(key.kid, key);
    if (!this.byKid.has(activeKid)) throw new Error(`The active encryption key ${activeKid} is not in the keyring`);
  }
  get keys() { return [...this.byKid.values()]; }
  has(kid: string) { return this.byKid.has(kid); }
  active() { return this.byKid.get(this.activeKid)!; }
  material(kid: string) { const key = this.byKid.get(kid); if (!key) throw new MissingKeyError(kid); return keyMaterial(key.secret); }
  /** The key that legacy-format values and VBENC1 backup files were written with. */
  legacyMaterial() { if (!this.legacyKid) throw new Error('No original encryption key is configured'); return this.material(this.legacyKid); }
  encrypt(value: unknown) { return `v2:${this.activeKid}:${sealWith(this.material(this.activeKid), value)}`; }
  decrypt<T>(encoded: string): T {
    if (typeof encoded !== 'string') throw new Error('Encrypted configuration is malformed');
    const kid = keyIdOf(encoded);
    if (kid !== null) { if (!KEY_ID_PATTERN.test(kid) || encoded[19] !== ':') throw new Error('Encrypted configuration is malformed'); return openWith<T>(this.material(kid), encoded.slice(20)); }
    // Legacy values carry no key ID: try the original key first, then every other key (GCM rejects a wrong key).
    const order = [...(this.legacyKid && this.byKid.has(this.legacyKid) ? [this.legacyKid] : []), ...this.keys.map(key => key.kid).filter(id => id !== this.legacyKid)];
    let lastError: unknown = new Error('No encryption key is configured');
    for (const id of order) { try { return openWith<T>(this.material(id), encoded); } catch (error) { lastError = error; } }
    throw lastError;
  }
  /** Keys as they travel in a full export package: every key, so the importing host can read everything. */
  toPackage(): KeyringFile {
    return { format: 'vaultback-keyring', version: 1, activeKid: this.activeKid, legacyKid: this.legacyKid, legacyRetiredAt: this.legacyRetiredAt, keys: this.keys.map(key => ({ kid: key.kid, secret: key.secret, status: key.kid === this.activeKid ? 'active' : 'retired', createdAt: key.createdAt, retiredAt: key.kid === this.activeKid ? null : key.retiredAt })) };
  }
}

/** Validates a keyring file or the keyring inside an export package. Throws on anything unexpected. */
export function parseKeyringFile(input: unknown): KeyringFile {
  const value = (typeof input === 'string' ? JSON.parse(input) : input) as any;
  if (!value || value.format !== 'vaultback-keyring' || value.version !== 1 || !Array.isArray(value.keys) || !value.keys.length) throw new Error('The encryption keyring is not a VaultBack keyring');
  const keys: KeyringFileKey[] = value.keys.map((key: any) => {
    const secret = String(key?.secret ?? '');
    if (!KEY_SECRET_PATTERN.test(secret)) throw new Error('The encryption keyring contains an invalid key');
    const kid = keyIdFor(secret); if (key.kid !== kid) throw new Error('The encryption keyring contains a key whose ID does not match');
    return { kid, secret, status: key.status === 'active' ? 'active' : 'retired', createdAt: typeof key.createdAt === 'string' ? key.createdAt : null, retiredAt: typeof key.retiredAt === 'string' ? key.retiredAt : null };
  });
  const activeKid = String(value.activeKid ?? '');
  if (!keys.some(key => key.kid === activeKid)) throw new Error('The encryption keyring does not contain its active key');
  const legacyKid = typeof value.legacyKid === 'string' && KEY_ID_PATTERN.test(value.legacyKid) ? value.legacyKid : null;
  return { format: 'vaultback-keyring', version: 1, activeKid, legacyKid, legacyRetiredAt: typeof value.legacyRetiredAt === 'string' ? value.legacyRetiredAt : null, keys };
}

/** Writes a file so that a crash leaves either the old or the new content, never a partial file. */
export function writeFileAtomic(file: string, content: string) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`; let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  } finally { if (fd !== undefined) fs.closeSync(fd); fs.rmSync(temporary, { force: true }); }
}

/**
 * Loads every configured key.
 * - `APP_ENCRYPTION_KEYS` (comma-separated, first is active) manages keys from the environment.
 * - Otherwise `DATA_DIR/.encryption-keyring.json` holds keys generated by rotation, with its active key.
 * - The original key (`APP_ENCRYPTION_KEY` or `DATA_DIR/.encryption-key`) is always included for decryption.
 * - With nothing configured, a new `.encryption-key` is generated as before.
 */
export function loadKeyring(dataDir: string, env: NodeJS.ProcessEnv = process.env): Keyring {
  const legacyPath = path.join(dataDir, LEGACY_KEY_FILE); const ringPath = path.join(dataDir, KEYRING_FILE);
  const envLegacy = env.APP_ENCRYPTION_KEY || '';
  const fileLegacy = fs.existsSync(legacyPath) ? fs.readFileSync(legacyPath, 'utf8').trim() : '';
  const legacySecret = envLegacy || fileLegacy;
  const ring = fs.existsSync(ringPath) ? parseKeyringFile(fs.readFileSync(ringPath, 'utf8')) : null;
  const envSecrets = String(env.APP_ENCRYPTION_KEYS || '').split(',').map(value => value.trim()).filter(Boolean);
  const entries: KeyEntry[] = [];
  const add = (secret: string, source: KeySource, createdAt: string | null = null, retiredAt: string | null = null) => {
    const kid = keyIdFor(secret); if (!entries.some(entry => entry.kid === kid)) entries.push({ kid, secret, status: 'retired', source, createdAt, retiredAt });
  };
  let activeKid: string; let legacyKid: string | null; let mode: KeyringMode = 'file';
  if (envSecrets.length) {
    mode = 'env';
    envSecrets.forEach(secret => add(secret, 'env'));
    ring?.keys.forEach(key => add(key.secret, 'file', key.createdAt, key.retiredAt));
    activeKid = keyIdFor(envSecrets[0]);
    legacyKid = legacySecret ? keyIdFor(legacySecret) : (ring?.legacyKid ?? keyIdFor(envSecrets[envSecrets.length - 1]));
  } else if (ring) {
    ring.keys.forEach(key => add(key.secret, 'file', key.createdAt, key.retiredAt));
    activeKid = ring.activeKid;
    legacyKid = legacySecret ? keyIdFor(legacySecret) : ring.legacyKid;
  } else {
    if (!legacySecret) {
      const generated = generateKeySecret(); fs.writeFileSync(legacyPath, generated, { encoding: 'utf8', mode: 0o600 });
      add(generated, 'legacy'); activeKid = legacyKid = keyIdFor(generated);
    } else { activeKid = legacyKid = keyIdFor(legacySecret); }
  }
  if (legacySecret) add(legacySecret, 'legacy', null, ring?.legacyRetiredAt ?? null);
  // A key file left behind next to APP_ENCRYPTION_KEY (for example after an import) still decrypts.
  if (fileLegacy && fileLegacy !== legacySecret) add(fileLegacy, 'legacy');
  try { if (fs.existsSync(legacyPath)) fs.chmodSync(legacyPath, 0o600); if (fs.existsSync(ringPath)) fs.chmodSync(ringPath, 0o600); fs.chmodSync(dataDir, 0o700); } catch {}
  for (const entry of entries) entry.status = entry.kid === activeKid ? 'active' : 'retired';
  return new Keyring(entries, activeKid, legacyKid, mode, ring?.legacyRetiredAt ?? null);
}

/** Copies the current key files into DATA_DIR/key-backups/<timestamp>/ and returns that folder (relative to DATA_DIR). */
export function backupKeyFiles(dataDir: string, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const relative = path.join(KEY_BACKUP_DIRECTORY, `${stamp}-${crypto.randomBytes(3).toString('hex')}`);
  const target = path.join(dataDir, relative);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.join(dataDir, KEY_BACKUP_DIRECTORY), 0o700); fs.chmodSync(target, 0o700); } catch {}
  for (const name of [LEGACY_KEY_FILE, KEYRING_FILE]) {
    const source = path.join(dataDir, name);
    if (fs.existsSync(source)) { fs.copyFileSync(source, path.join(target, name), fs.constants.COPYFILE_EXCL); try { fs.chmodSync(path.join(target, name), 0o600); } catch {} }
  }
  return relative.split(path.sep).join('/');
}

/** Every column that holds values from DatabaseService.encrypt(). `app_settings` mixes encrypted and plaintext rows. */
export const ENCRYPTED_COLUMNS: { table: string; id: string; column: string; mixed?: boolean }[] = [
  { table: 'database_connections', id: 'id', column: 'password_enc' },
  { table: 'storage_targets', id: 'id', column: 'config_enc' },
  { table: 'users', id: 'id', column: 'mfa_secret_enc' },
  { table: 'users', id: 'id', column: 'mfa_pending_secret_enc' },
  { table: 'app_settings', id: 'key', column: 'value', mixed: true }
];
export type EncryptedValue = { table: string; id: string; column: string; idColumn: string; value: string };
/** Lists encrypted values through any query function; tables or columns an older schema lacks are skipped. */
export function collectEncryptedValues(all: (sql: string) => Record<string, unknown>[]): EncryptedValue[] {
  const values: EncryptedValue[] = [];
  for (const spec of ENCRYPTED_COLUMNS) {
    let rows: Record<string, unknown>[];
    try { rows = all(`SELECT ${spec.id} as id, ${spec.column} as value FROM ${spec.table} WHERE ${spec.column} IS NOT NULL`); } catch { continue; }
    for (const row of rows) {
      const value = row.value;
      if (spec.mixed ? !looksEncrypted(value) : typeof value !== 'string' || !value) continue;
      values.push({ table: spec.table, id: String(row.id), column: spec.column, idColumn: spec.id, value: value as string });
    }
  }
  return values;
}
