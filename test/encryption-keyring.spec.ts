import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ForbiddenException, BadRequestException } from '@nestjs/common';
import { DatabaseService } from '../src/database/database.service';
import { BackupService } from '../src/backup/backup.service';
import { SystemService } from '../src/system/system.service';
import { SystemController } from '../src/system/system.controller';
import { KEYRING_FILE, keyIdFor, looksEncrypted } from '../src/database/keyring';

// The format every release before versioned keys wrote: iv.tag.body under SHA-256 of the key string.
function legacyEncrypt(secret: string, value: unknown) {
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

describe('versioned encryption keys', () => {
  let directory: string; let store: DatabaseService; let system: SystemService;
  const saved: Record<string, string | undefined> = {};
  const envNames = ['DATA_DIR', 'APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEYS'];
  beforeEach(async () => {
    for (const name of envNames) saved[name] = process.env[name];
    delete process.env.APP_ENCRYPTION_KEY; delete process.env.APP_ENCRYPTION_KEYS;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-keyring-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    system = new SystemService(store, { publish: jest.fn() } as any);
  });
  afterEach(() => {
    store.onModuleDestroy();
    for (const name of envNames) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const reopen = async () => { store.onModuleDestroy(); store = new DatabaseService(); await store.onModuleInit(); system = new SystemService(store, { publish: jest.fn() } as any); };
  const legacySecret = () => fs.readFileSync(path.join(directory, '.encryption-key'), 'utf8').trim();
  const seed = () => {
    const now = store.now();
    store.db.prepare('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('owner', 'owner', 'hash', 'admin', now);
    store.db.prepare('UPDATE users SET mfa_secret_enc = ? WHERE id = ?').run(store.encrypt('JBSWY3DPEHPK3PXP'), 'owner');
    store.db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c1', 'Source', 'mysql', '127.0.0.1', 3306, 'u', store.encrypt('db-secret'), 'app', now);
    store.db.prepare('INSERT INTO storage_targets (id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s1', 'Local', 'local', store.encrypt({ path: directory, token: 'storage-secret' }), now);
    store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('notification_settings', store.encrypt({ webhookUrl: 'https://hooks.invalid/secret' }));
    store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('notification_event_cursor', '42');
  };
  const encryptedValues = () => [
    (store.db.prepare('SELECT password_enc as v FROM database_connections').get() as any).v,
    (store.db.prepare('SELECT config_enc as v FROM storage_targets').get() as any).v,
    (store.db.prepare('SELECT mfa_secret_enc as v FROM users').get() as any).v,
    (store.db.prepare("SELECT value as v FROM app_settings WHERE key = 'notification_settings'").get() as any).v
  ] as string[];

  it('writes ciphertext that carries the key ID and still reads the legacy format', async () => {
    const encoded = store.encrypt({ a: 1 });
    expect(encoded).toMatch(new RegExp(`^v2:${keyIdFor(legacySecret())}:`));
    expect(store.decrypt(encoded)).toEqual({ a: 1 });
    const legacy = legacyEncrypt(legacySecret(), 'old-secret');
    expect(store.decrypt(legacy)).toBe('old-secret');
    expect(looksEncrypted(encoded)).toBe(true);
    expect(looksEncrypted(legacy)).toBe(true);
    expect(looksEncrypted('42')).toBe(false);
    expect(looksEncrypted('{"enabled":true}')).toBe(false);
  });

  it('checks legacy and versioned values together and names a key that is missing', async () => {
    store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('legacy_row', legacyEncrypt(legacySecret(), { x: 1 }));
    store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('versioned_row', store.encrypt({ y: 2 }));
    await reopen();
    expect(store.encryptionStatus()).toMatchObject({ status: 'ok' });
    expect(store.encryptionStatus().checkedRecords).toBeGreaterThanOrEqual(2);
    store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('foreign_row', `v2:${'0'.repeat(16)}:${legacyEncrypt('another-key-entirely-0000000000000', 1)}`);
    await reopen();
    expect(store.encryptionStatus().status).toBe('error');
    expect(store.encryptionStatus().message).toContain('0'.repeat(16));
  });

  it('decrypts with every key listed in APP_ENCRYPTION_KEYS and encrypts with the first', async () => {
    const original = legacySecret(); seed(); const before = encryptedValues();
    const next = crypto.randomBytes(32).toString('hex');
    store.onModuleDestroy(); fs.rmSync(path.join(directory, '.encryption-key'));
    process.env.APP_ENCRYPTION_KEYS = `${next},${original}`;
    store = new DatabaseService(); await store.onModuleInit();
    expect(store.encryptionStatus().status).toBe('ok');
    expect(store.decrypt(before[0])).toBe('db-secret');
    expect(store.encrypt('x')).toMatch(new RegExp(`^v2:${keyIdFor(next)}:`));
    expect(fs.existsSync(path.join(directory, '.encryption-key'))).toBe(false);
  });

  it('rotates: backs up the keyring, re-encrypts every encrypted column, retires the old key and audits it', async () => {
    seed(); system.audit('owner', 'config.export');
    const oldKid = keyIdFor(legacySecret());
    const result = store.rotateEncryptionKey({ userId: 'owner', username: 'owner' });
    expect(result.generated).toBe(true);
    expect(result.newActiveKid).not.toBe(oldKid);
    // Four credentials plus the stored audit chain key.
    expect(result.reencrypted).toBe(5);
    for (const value of encryptedValues()) expect(value.startsWith(`v2:${result.newActiveKid}:`)).toBe(true);
    // The previous key is kept: both the original key file and the backup copy are still there.
    expect(fs.existsSync(path.join(directory, '.encryption-key'))).toBe(true);
    const backups = fs.readdirSync(path.join(directory, 'key-backups'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(directory, 'key-backups', backups[0], '.encryption-key'), 'utf8').trim()).toBe(legacySecret());
    const ring = JSON.parse(fs.readFileSync(path.join(directory, KEYRING_FILE), 'utf8'));
    expect(ring).toMatchObject({ format: 'vaultback-keyring', version: 1, activeKid: result.newActiveKid });
    const status = system.encryptionKeys();
    expect(JSON.stringify(status)).not.toContain(legacySecret());
    expect(status.keys.find((key: any) => key.kid === oldKid)).toMatchObject({ status: 'retired', records: 0 });
    expect(status.keys.find((key: any) => key.kid === result.newActiveKid)).toMatchObject({ status: 'active', records: 5 });
    const audit = store.db.prepare("SELECT metadata_json FROM audit_logs WHERE action = 'encryption.key_rotate'").get() as any;
    expect(audit).toBeDefined();
    expect(audit.metadata_json).not.toContain(legacySecret());
    expect(JSON.parse(audit.metadata_json)).toMatchObject({ previousActiveKid: oldKid, newActiveKid: result.newActiveKid, reencrypted: 5 });
    expect(system.verifyAudit()).toMatchObject({ status: 'intact' });
    await reopen();
    expect(store.encryptionStatus()).toMatchObject({ status: 'ok' });
    expect(store.decrypt(encryptedValues()[0])).toBe('db-secret');
    expect(store.decrypt<any>(encryptedValues()[1]).token).toBe('storage-secret');
    expect(system.verifyAudit()).toMatchObject({ status: 'intact' });
    system.audit('owner', 'config.export');
    expect(system.verifyAudit()).toMatchObject({ status: 'intact' });
  });

  it('refuses to rotate when a stored value cannot be decrypted and changes nothing', async () => {
    seed();
    store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('broken', legacyEncrypt('a-key-this-instance-never-had-000000', 1));
    await reopen();
    const before = encryptedValues();
    expect(() => store.rotateEncryptionKey({ userId: 'owner', username: 'owner' })).toThrow();
    expect(encryptedValues()).toEqual(before);
    expect(fs.existsSync(path.join(directory, KEYRING_FILE))).toBe(false);
  });

  it('encrypts new backup files under the active key ID and still decrypts the legacy file format', async () => {
    const backups: any = new BackupService(store, {} as any, {} as any, {} as any);
    const plain = path.join(directory, 'dump.sql'); fs.writeFileSync(plain, 'SELECT 1;\n'.repeat(100));
    const legacyFile = path.join(directory, 'legacy.sql.enc');
    const iv = crypto.randomBytes(12); const legacyKey = crypto.createHmac('sha256', crypto.createHash('sha256').update(legacySecret()).digest()).update('backup-file-v1').digest();
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv); const body = Buffer.concat([cipher.update(fs.readFileSync(plain)), cipher.final()]);
    fs.writeFileSync(legacyFile, Buffer.concat([Buffer.from('VBENC1'), iv, body, cipher.getAuthTag()]));
    store.rotateEncryptionKey({ userId: 'owner', username: 'owner' });
    const encrypted = path.join(directory, 'dump.sql.enc'); await backups.encryptFile(plain, encrypted);
    const header = fs.readFileSync(encrypted).subarray(0, 22).toString('latin1');
    expect(header).toBe(`VBENC2${store.activeKeyId()}`);
    const roundTrip = path.join(directory, 'round.sql'); await backups.decryptFile(encrypted, roundTrip);
    expect(fs.readFileSync(roundTrip)).toEqual(fs.readFileSync(plain));
    const legacyOut = path.join(directory, 'legacy.sql'); await backups.decryptFile(legacyFile, legacyOut);
    expect(fs.readFileSync(legacyOut)).toEqual(fs.readFileSync(plain));
  });

  describe('rotation route', () => {
    const auth = (primary: boolean, passwordOk: boolean) => ({ requireAdmin: jest.fn().mockReturnValue({ user_id: 'owner', username: 'owner' }), isPrimaryUser: jest.fn().mockReturnValue(primary), verifyUserPassword: jest.fn().mockResolvedValue(passwordOk) });
    it('requires the first administrator, the typed phrase and the current password', async () => {
      seed();
      const rotate = jest.spyOn(store, 'rotateEncryptionKey');
      const notPrimary = auth(false, true);
      await expect(new SystemController(system, notPrimary as any).rotateEncryptionKey({ method: 'POST' } as any, { currentPassword: 'pw', confirmation: 'ROTATE ENCRYPTION KEY' } as any)).rejects.toThrow(ForbiddenException);
      expect(notPrimary.requireAdmin).toHaveBeenCalledWith(expect.anything(), true, { browserOnly: true });
      await expect(new SystemController(system, auth(true, true) as any).rotateEncryptionKey({ method: 'POST' } as any, { currentPassword: 'pw', confirmation: 'rotate' } as any)).rejects.toThrow(BadRequestException);
      await expect(new SystemController(system, auth(true, false) as any).rotateEncryptionKey({ method: 'POST' } as any, { currentPassword: 'bad', confirmation: 'ROTATE ENCRYPTION KEY' } as any)).rejects.toThrow(ForbiddenException);
      expect(rotate).not.toHaveBeenCalled();
      const result = await new SystemController(system, auth(true, true) as any).rotateEncryptionKey({ method: 'POST' } as any, { currentPassword: 'pw', confirmation: 'ROTATE ENCRYPTION KEY' } as any);
      expect(result).toMatchObject({ ok: true, generated: true });
      expect(JSON.stringify(result)).not.toContain(legacySecret());
    });
  });
});
