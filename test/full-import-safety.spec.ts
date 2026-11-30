import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import initSqlJs from 'sql.js';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { FULL_IMPORT_CONFIRMATION } from '../src/system/system.service';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';
import { SystemController } from '../src/system/system.controller';

describe('full configuration import safety', () => {
  let directory: string; let previous: string | undefined; let previousKey: string | undefined; let store: DatabaseService; let system: SystemService;
  const password = 'export-password-123';
  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousKey = process.env.APP_ENCRYPTION_KEY; delete process.env.APP_ENCRYPTION_KEY;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-import-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    system = new SystemService(store, { publish: jest.fn() } as any);
    store.db.prepare('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('owner', 'owner', 'hash', 'admin', store.now());
    store.db.prepare('INSERT INTO sessions (id,user_id,csrf_token,expires_at,created_at) VALUES (?,?,?,?,?)').run('stolen-session', 'owner', 'csrf', new Date(Date.now() + 3600000).toISOString(), store.now());
    store.db.prepare('INSERT INTO api_tokens (id,user_id,name,token_hash,token_prefix,scope,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)').run('token-1', 'owner', 'ci', 'a'.repeat(64), 'vbt_aaaaaaaa', 'admin', store.now(), new Date(Date.now() + 86400000).toISOString());
    store.onModuleDestroy(); store = new DatabaseService(); await store.onModuleInit();
    system = new SystemService(store, { publish: jest.fn() } as any);
  });
  afterEach(() => {
    store.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    if (previousKey === undefined) delete process.env.APP_ENCRYPTION_KEY; else process.env.APP_ENCRYPTION_KEY = previousKey;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const stagedRows = async (sql: string) => {
    const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
    const staged = new SQL.Database(new Uint8Array(fs.readFileSync(path.join(directory, 'vaultback.pending.sqlite'))));
    try { return staged.exec(sql)[0]?.values || []; } finally { staged.close(); }
  };

  it('refuses the import to administrators other than the first one', async () => {
    const auth = { requireAdmin: jest.fn().mockReturnValue({ user_id: 'second-admin' }), isPrimaryUser: jest.fn().mockReturnValue(false) };
    const importFull = jest.spyOn(system, 'importFull');
    const controller = new SystemController(system, auth as any);
    await expect(controller.fullImport({ method: 'POST' } as any, { package: {}, password } as any)).rejects.toThrow(ForbiddenException);
    expect(auth.requireAdmin).toHaveBeenCalledWith(expect.anything(), true, { browserOnly: true });
    expect(importFull).not.toHaveBeenCalled();
  });

  it('stages a database without sessions and with an audit record of the import', async () => {
    const pkg = await system.fullExport(password);
    await system.importFull(pkg, password, 'owner');
    expect(await stagedRows('SELECT COUNT(*) FROM sessions')).toEqual([[0]]);
    expect(await stagedRows('SELECT COUNT(*) FROM api_tokens')).toEqual([[0]]);
    const audit = await stagedRows("SELECT user_id, action FROM audit_logs WHERE action = 'config.full_import'");
    expect(audit).toEqual([['owner', 'config.full_import']]);
  });

  it('leaves sessions and API tokens out of the exported database while keeping the live ones', async () => {
    const pkg = await system.fullExport(password);
    const decipher = crypto.createDecipheriv('aes-256-gcm', await (system as any).exportKey(password, Buffer.from(pkg.salt, 'base64url'), pkg.kdfParams), Buffer.from(pkg.iv, 'base64url'));
    decipher.setAAD(Buffer.from('vaultback-full-export-v3')); decipher.setAuthTag(Buffer.from(pkg.tag, 'base64url'));
    const decoded = JSON.parse(Buffer.concat([decipher.update(Buffer.from(pkg.ciphertext, 'base64url')), decipher.final()]).toString('utf8'));
    const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
    const exported = new SQL.Database(new Uint8Array(Buffer.from(decoded.database, 'base64url')));
    try {
      expect(exported.exec('SELECT COUNT(*) FROM sessions')[0].values).toEqual([[0]]);
      expect(exported.exec('SELECT COUNT(*) FROM api_tokens')[0].values).toEqual([[0]]);
      expect(exported.exec('SELECT COUNT(*) FROM users')[0].values).toEqual([[1]]);
    } finally { exported.close(); }
    expect(Number((store.db.prepare('SELECT COUNT(*) as count FROM sessions').get() as any).count)).toBe(1);
    expect(Number((store.db.prepare('SELECT COUNT(*) as count FROM api_tokens').get() as any).count)).toBe(1);
  });

  it('rejects a package whose database fails the integrity check', async () => {
    const corrupt = Buffer.alloc(4096, 0x41); Buffer.from('SQLite format 3\0').copy(corrupt);
    await expect((system as any).prepareImportedDatabase(corrupt, 'owner')).rejects.toThrow(BadRequestException);
    expect(fs.existsSync(path.join(directory, 'vaultback.pending.sqlite'))).toBe(false);
  });
  const primaryAuth = (passwordMatches: boolean) => ({ requireAdmin: jest.fn().mockReturnValue({ user_id: 'owner', username: 'owner' }), isPrimaryUser: jest.fn().mockReturnValue(true), verifyUserPassword: jest.fn().mockResolvedValue(passwordMatches) });

  it('requires the typed confirmation phrase before importing', async () => {
    const auth = primaryAuth(true);
    const importFull = jest.spyOn(system, 'importFull');
    const controller = new SystemController(system, auth as any);
    await expect(controller.fullImport({ method: 'POST' } as any, { package: {}, password, currentPassword: 'owner-password-123', confirmation: 'replace' } as any)).rejects.toThrow(BadRequestException);
    await expect(controller.fullImport({ method: 'POST' } as any, { package: {}, password, currentPassword: 'owner-password-123' } as any)).rejects.toThrow(BadRequestException);
    expect(importFull).not.toHaveBeenCalled();
  });

  it('requires the current password of the importing administrator', async () => {
    const auth = primaryAuth(false);
    const importFull = jest.spyOn(system, 'importFull');
    const controller = new SystemController(system, auth as any);
    await expect(controller.fullImport({ method: 'POST' } as any, { package: {}, password, currentPassword: 'wrong-password', confirmation: FULL_IMPORT_CONFIRMATION } as any)).rejects.toThrow(ForbiddenException);
    expect(auth.verifyUserPassword).toHaveBeenCalledWith('owner', 'wrong-password');
    expect(importFull).not.toHaveBeenCalled();
    const rejected = store.db.prepare("SELECT COUNT(*) as count FROM audit_logs WHERE action = 'config.full_import_rejected'").get() as any;
    expect(Number(rejected.count)).toBe(1);
  });

  it('stages the import after the password and confirmation are checked', async () => {
    const auth = primaryAuth(true);
    const controller = new SystemController(system, auth as any);
    const pkg = await system.fullExport(password);
    await expect(controller.fullImport({ method: 'POST' } as any, { package: pkg, password, currentPassword: 'owner-password-123', confirmation: FULL_IMPORT_CONFIRMATION } as any)).resolves.toHaveProperty('requiresRestart', true);
    expect(fs.existsSync(path.join(directory, 'vaultback.pending.sqlite'))).toBe(true);
  });
});
