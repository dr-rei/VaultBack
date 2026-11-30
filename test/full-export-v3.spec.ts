import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';
import { KEYRING_FILE } from '../src/database/keyring';

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

describe('hardened full export', () => {
  const saved: Record<string, string | undefined> = {};
  const envNames = ['DATA_DIR', 'APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEYS'];
  const directories: string[] = []; const stores: DatabaseService[] = [];
  const password = 'a-long-export-password-16';
  beforeEach(() => { for (const name of envNames) saved[name] = process.env[name]; delete process.env.APP_ENCRYPTION_KEY; delete process.env.APP_ENCRYPTION_KEYS; });
  afterEach(() => {
    for (const store of stores.splice(0)) { try { store.onModuleDestroy(); } catch {} }
    for (const name of envNames) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });
  const open = async (directory?: string) => {
    const dir = directory ?? fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-export3-')); if (!directory) directories.push(dir);
    process.env.DATA_DIR = dir; const store = new DatabaseService(); await store.onModuleInit(); stores.push(store);
    return { dir, store, system: new SystemService(store, { publish: jest.fn() } as any) };
  };
  const close = (store: DatabaseService) => { store.onModuleDestroy(); stores.splice(stores.indexOf(store), 1); };
  const seed = (store: DatabaseService) => {
    store.db.prepare('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('owner', 'owner', 'hash', 'admin', store.now());
    store.db.prepare('INSERT INTO database_connections (id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c1', 'Source', 'mysql', '127.0.0.1', 3306, 'u', store.encrypt('db-secret'), 'app', store.now());
  };

  it('writes a version 3 package with scrypt N of at least 2^17 and a 16-character minimum', async () => {
    const { system } = await open();
    await expect(system.fullExport('fifteen-chars!!')).rejects.toThrow(BadRequestException);
    const pkg: any = await system.fullExport(password);
    expect(pkg).toMatchObject({ format: 'vaultback-encrypted-export', version: 3, kdf: 'scrypt' });
    expect(pkg.kdfParams.N).toBeGreaterThanOrEqual(2 ** 17);
    expect(JSON.stringify(pkg)).not.toContain(fs.readFileSync(path.join(process.env.DATA_DIR!, '.encryption-key'), 'utf8').trim());
  });

  it('moves every key to a fresh host so rotated and legacy credentials both decrypt there', async () => {
    const source = await open(); seed(source.store);
    source.store.db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run('old_value', (() => {
      const secret = fs.readFileSync(path.join(source.dir, '.encryption-key'), 'utf8').trim(); const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), iv); const body = Buffer.concat([cipher.update(JSON.stringify('legacy-value')), cipher.final()]);
      return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
    })());
    source.store.rotateEncryptionKey({ userId: 'owner', username: 'owner' });
    source.system.audit('owner', 'config.export');
    const pkg = await source.system.fullExport(password);
    close(source.store);

    const target = await open();
    await target.system.importFull(pkg, password, 'owner', 'owner');
    expect(fs.existsSync(path.join(target.dir, `${KEYRING_FILE}.pending`))).toBe(true);
    close(target.store);
    const restarted = await open(target.dir);
    expect(restarted.store.encryptionStatus()).toMatchObject({ status: 'ok' });
    expect(restarted.store.decrypt((restarted.store.db.prepare('SELECT password_enc as v FROM database_connections').get() as any).v)).toBe('db-secret');
    expect(restarted.store.decrypt((restarted.store.db.prepare("SELECT value as v FROM app_settings WHERE key = 'old_value'").get() as any).v)).toBe('legacy-value');
    expect(fs.existsSync(path.join(target.dir, KEYRING_FILE))).toBe(true);
    // The retired key travels too, so files encrypted before the rotation stay readable on the new host.
    expect(restarted.system.encryptionKeys().keys.map((key: any) => key.status).sort()).toEqual(['active', 'retired']);
    expect(restarted.system.verifyAudit()).toMatchObject({ status: 'intact' });
  });

  it('still imports a version 2 package with its 12-character password rule', async () => {
    const { store, system, dir } = await open(); seed(store);
    const secret = fs.readFileSync(path.join(dir, '.encryption-key'), 'utf8').trim();
    const legacyPassword = 'twelve-chars';
    const payload = Buffer.from(JSON.stringify({ format: 'vaultback-full-export', version: 2, database: store.db.exportWithoutRows(['sessions', 'api_tokens']).toString('base64url'), encryptionKey: secret }));
    const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(legacyPassword, salt, 32, { N: 16384, r: 8, p: 1 }), iv); cipher.setAAD(Buffer.from('vaultback-full-export-v1'));
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const pkg = { format: 'vaultback-encrypted-export', version: 2, kdf: 'scrypt', salt: salt.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') };
    await expect(system.importFull(pkg, legacyPassword, 'owner', 'owner')).resolves.toMatchObject({ requiresRestart: true });
    expect(fs.readFileSync(path.join(dir, '.encryption-key.pending'), 'utf8')).toBe(secret);
  });

  it('refuses a version 3 package with a short password and a package whose keys cannot decrypt its database', async () => {
    const { store, system, dir } = await open(); seed(store);
    const pkg: any = await system.fullExport(password);
    await expect(system.importFull({ ...pkg }, 'short-password', 'owner')).rejects.toThrow(/16 characters/);
    // A version 2 package carrying the wrong key must be refused rather than staged.
    const payload = Buffer.from(JSON.stringify({ format: 'vaultback-full-export', version: 2, database: store.db.exportWithoutRows(['sessions']).toString('base64url'), encryptionKey: 'f'.repeat(64) }));
    const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }), iv); cipher.setAAD(Buffer.from('vaultback-full-export-v1'));
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    await expect(system.importFull({ format: 'vaultback-encrypted-export', version: 2, kdf: 'scrypt', salt: salt.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') }, password, 'owner')).rejects.toThrow(/cannot decrypt/);
    expect(fs.existsSync(path.join(dir, 'vaultback.pending.sqlite'))).toBe(false);
  });

  it('warns plainly in the UI and enforces 16 characters in the browser', () => {
    expect(html).toMatch(/every saved credential/i);
    expect(html).toMatch(/encryption key/i);
    expect(html).toMatch(/id="full-export-password"[^>]*minlength="16"/);
    expect(appJs).toMatch(/password\.length < 16/);
  });
});
