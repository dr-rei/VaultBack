import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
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
    expect(auth.requireAdmin).toHaveBeenCalledWith(expect.anything(), true);
    expect(importFull).not.toHaveBeenCalled();
  });

  it('stages a database without sessions and with an audit record of the import', async () => {
    const pkg = system.fullExport(password);
    await system.importFull(pkg, password, 'owner');
    expect(await stagedRows('SELECT COUNT(*) FROM sessions')).toEqual([[0]]);
    const audit = await stagedRows("SELECT user_id, action FROM audit_logs WHERE action = 'config.full_import'");
    expect(audit).toEqual([['owner', 'config.full_import']]);
  });

  it('rejects a package whose database fails the integrity check', async () => {
    const corrupt = Buffer.alloc(4096, 0x41); Buffer.from('SQLite format 3\0').copy(corrupt);
    await expect((system as any).prepareImportedDatabase(corrupt, 'owner')).rejects.toThrow(BadRequestException);
    expect(fs.existsSync(path.join(directory, 'vaultback.pending.sqlite'))).toBe(false);
  });
});
