import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import initSqlJs from 'sql.js';
import { lastValueFrom, of, throwError } from 'rxjs';
import { BadRequestException, ForbiddenException, RequestMethod, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';
import { SystemController } from '../src/system/system.controller';
import { AuditInterceptor } from '../src/common/audit.interceptor';
import { AuthService } from '../src/auth/auth.service';
import { AUDITED_ROUTE } from '../src/common/audited.decorator';
import { auditRowHash, auditRowsToCsv, deriveAuditChainKey, deriveAuditChainKeyFromSecret, sqlJsAuditStore, verifyAuditChain } from '../src/database/audit-chain';
import { AuthController } from '../src/auth/auth.controller';
import { BackupController } from '../src/backup/backup.controller';
import { ExecutionController } from '../src/backup/execution.controller';
import { RecoveryController } from '../src/recovery/recovery.controller';
import { StorageController } from '../src/storage/storage.controller';
import { AssetCacheController } from '../src/system/asset-cache.controller';
import { RealtimeController } from '../src/system/realtime.controller';
import { HealthController } from '../src/system/health.controller';
import { AppController } from '../src/app.controller';

describe('audit log', () => {
  let directory: string; let previous: string | undefined; let previousKey: string | undefined; let store: DatabaseService; let system: SystemService;
  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousKey = process.env.APP_ENCRYPTION_KEY; delete process.env.APP_ENCRYPTION_KEY;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-audit-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    system = new SystemService(store, { publish: jest.fn() } as any);
    store.db.prepare('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('owner', 'owner', 'hash', 'admin', store.now());
  });
  afterEach(() => {
    store.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    if (previousKey === undefined) delete process.env.APP_ENCRYPTION_KEY; else process.env.APP_ENCRYPTION_KEY = previousKey;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const rows = () => store.db.prepare('SELECT * FROM audit_logs ORDER BY sequence IS NOT NULL, sequence, id').all() as any[];
  const reopen = async () => { store.onModuleDestroy(); store = new DatabaseService(); await store.onModuleInit(); system = new SystemService(store, { publish: jest.fn() } as any); };

  describe('hash chain', () => {
    it('starts with a genesis row and chains every new row with an HKDF-derived key, separate from the encryption key', () => {
      system.audit('owner', 'settings.notifications.update', undefined, undefined, { provider: 'discord' });
      system.audit('owner', 'config.export');
      const all = rows();
      expect(all.map(row => [row.sequence, row.action])).toEqual([[1, 'audit.chain.started'], [2, 'settings.notifications.update'], [3, 'config.export']]);
      expect(all[1].prev_hash).toBe(all[0].hash);
      expect(all[2].prev_hash).toBe(all[1].hash);
      expect(all[1]).toMatchObject({ user_id: 'owner', actor_name: 'owner', outcome: 'success' });
      const keyMaterial = crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, '.encryption-key'), 'utf8').trim()).digest();
      const auditKey = deriveAuditChainKey(keyMaterial);
      expect(auditKey.equals(keyMaterial)).toBe(false);
      expect(auditKey.equals(store.deriveKey('vaultback-audit-chain-v1'))).toBe(false);
      expect(auditRowHash(auditKey, all[2])).toBe(all[2].hash);
      expect(system.verifyAudit()).toMatchObject({ status: 'intact', chainedRows: 3, preChainRows: 0, headSequence: 3, firstBroken: null });
    });

    it('stays intact across a restart', async () => {
      system.audit('owner', 'config.export');
      await reopen();
      system.audit('owner', 'config.export');
      expect(rows().filter(row => row.action === 'audit.chain.started')).toHaveLength(1);
      expect(system.verifyAudit()).toMatchObject({ status: 'intact', chainedRows: 3 });
    });

    it('reports the first changed row', () => {
      for (let index = 0; index < 4; index++) system.audit('owner', 'config.export', undefined, undefined, { index });
      store.db.prepare('UPDATE audit_logs SET metadata_json = ? WHERE sequence = 3').run(JSON.stringify({ index: 99 }));
      store.db.prepare('UPDATE audit_logs SET action = ? WHERE sequence = 4').run('changed');
      expect(system.verifyAudit()).toMatchObject({ status: 'broken', firstBroken: { sequence: 3, reason: 'hash_mismatch' } });
    });

    it('reports a removed middle row and a removed last row', () => {
      for (let index = 0; index < 4; index++) system.audit('owner', 'config.export', undefined, undefined, { index });
      store.db.prepare('DELETE FROM audit_logs WHERE sequence = 5').run();
      expect(system.verifyAudit()).toMatchObject({ status: 'broken', firstBroken: { sequence: 4, reason: 'head_mismatch' } });
      store.db.prepare('DELETE FROM audit_logs WHERE sequence = 3').run();
      expect(system.verifyAudit()).toMatchObject({ status: 'broken', firstBroken: { sequence: 4, reason: 'sequence_gap' } });
    });

    it('does not start a fresh chain after every chained row was removed', async () => {
      for (let index = 0; index < 3; index++) system.audit('owner', 'config.export', undefined, undefined, { index });
      store.db.prepare('DELETE FROM audit_logs WHERE sequence IS NOT NULL').run();
      await reopen();
      system.audit('owner', 'config.export');
      expect(system.verifyAudit()).toMatchObject({ status: 'broken', firstBroken: { reason: 'genesis_missing' } });
      expect(rows().map(row => row.sequence)).toEqual([5]);
    });

    it('detects a row inserted without the chain', () => {
      system.audit('owner', 'config.export');
      store.db.prepare('INSERT INTO audit_logs (id,user_id,action,created_at) VALUES (?,?,?,?)').run('forged', 'owner', 'config.export', store.now());
      expect(system.verifyAudit()).toMatchObject({ status: 'broken', firstBroken: { sequence: 1, reason: 'pre_chain_modified' } });
    });

    it('anchors rows written before the upgrade as a pre-chain segment and detects later changes to them', async () => {
      store.onModuleDestroy();
      const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
      const legacy = new SQL.Database();
      legacy.run('CREATE TABLE audit_logs (id TEXT PRIMARY KEY, user_id TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL)');
      legacy.run('INSERT INTO audit_logs VALUES (?,?,?,?,?,?,?)', ['old-1', 'owner', 'config.export', null, null, null, '2026-01-01T00:00:00.000Z']);
      legacy.run('INSERT INTO audit_logs VALUES (?,?,?,?,?,?,?)', ['old-2', 'owner', 'system.restart', null, null, '{"a":1}', '2026-01-02T00:00:00.000Z']);
      fs.writeFileSync(path.join(directory, 'vaultback.sqlite'), Buffer.from(legacy.export())); legacy.close();
      store = new DatabaseService(); await store.onModuleInit(); system = new SystemService(store, { publish: jest.fn() } as any);
      system.audit(null, 'config.export');
      const genesis = rows().find(row => row.action === 'audit.chain.started');
      expect(JSON.parse(genesis.metadata_json)).toMatchObject({ preChainRows: 2, preChainDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(system.verifyAudit()).toMatchObject({ status: 'intact', preChainRows: 2, chainedRows: 2 });
      expect(system.listAudit({}).items.map((item: any) => item.id)).toEqual(expect.arrayContaining(['old-1', 'old-2']));
      store.db.prepare('UPDATE audit_logs SET metadata_json = ? WHERE id = ?').run('{"a":2}', 'old-2');
      expect(system.verifyAudit()).toMatchObject({ status: 'broken', firstBroken: { sequence: 1, reason: 'pre_chain_modified' } });
    });

    it('chains the import record of a staged full import with the package key', async () => {
      system.audit('owner', 'config.export');
      const password = 'export-password-123';
      await system.importFull(await system.fullExport(password), password, 'owner', 'owner');
      const SQL = await initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
      const staged = new SQL.Database(new Uint8Array(fs.readFileSync(path.join(directory, 'vaultback.pending.sqlite'))));
      try {
        const key = deriveAuditChainKeyFromSecret(fs.readFileSync(path.join(directory, '.encryption-key.pending'), 'utf8'));
        const report = verifyAuditChain(sqlJsAuditStore(staged), key, store.now());
        expect(report).toMatchObject({ status: 'intact', chainedRows: 3, preChainRows: 0 });
      } finally { staged.close(); }
    });

    it('never prunes audit rows on restart', async () => {
      for (let index = 0; index < 5; index++) system.audit('owner', 'config.export');
      await reopen();
      expect(rows()).toHaveLength(6);
    });
  });

  describe('export', () => {
    beforeEach(() => {
      system.audit('owner', 'config.export', undefined, undefined, { note: '=HYPERLINK("http://example.invalid")' });
    });
    const today = () => new Date().toISOString().slice(0, 10);

    it('exports JSON with chain fields, the integrity report and date filters', () => {
      const all = JSON.parse(system.exportAudit({ format: 'json' }).body);
      expect(all).toMatchObject({ format: 'vaultback-audit-export', version: 1, integrity: { status: expect.any(String) } });
      expect(all.rows[0]).toEqual(expect.objectContaining({ sequence: 1, hash: expect.any(String), prev_hash: expect.any(String) }));
      const filtered = JSON.parse(system.exportAudit({ format: 'json', from: today(), to: today() }).body);
      expect(filtered.rows.map((row: any) => row.sequence)).toEqual([1, 2]);
      const second = JSON.parse(system.exportAudit({ format: 'json', from: filtered.rows[1].created_at }).body);
      expect(second.rows.map((row: any) => row.sequence)).toEqual([2]);
      const earlier = JSON.parse(system.exportAudit({ format: 'json', from: '2000-01-01', to: '2000-01-02' }).body);
      expect(earlier.rows).toEqual([]);
      expect(() => system.exportAudit({ format: 'json', from: '2000-01-03', to: '2000-01-02' })).toThrow(BadRequestException);
      expect(() => system.exportAudit({ format: 'json', from: 'yesterday' })).toThrow(BadRequestException);
      expect(() => system.exportAudit({ format: 'xml' })).toThrow(BadRequestException);
    });

    it('exports CSV with formula cells neutralised', () => {
      const csv = system.exportAudit({ format: 'csv' });
      expect(csv.contentType).toContain('text/csv');
      const lines = csv.body.trim().split('\r\n');
      expect(lines[0]).toBe('sequence,id,created_at,user_id,actor_name,ip,outcome,action,entity_type,entity_id,metadata_json,prev_hash,hash');
      expect(lines).toHaveLength(3);
      expect(auditRowsToCsv([{ action: '=cmd()', metadata_json: '+1', id: '@x' } as any])).toContain("'=cmd()");
    });

    it('lets only administrators export and verify, and audits the export', async () => {
      const viewer = { requireAdmin: jest.fn(() => { throw new ForbiddenException('Administrator permission required'); }) };
      const denied = new SystemController(system, viewer as any);
      expect(() => denied.verifyAudit({ method: 'GET', query: {} } as any)).toThrow(ForbiddenException);
      const reply = { header: jest.fn().mockReturnThis(), type: jest.fn().mockReturnThis(), send: jest.fn(value => value) };
      expect(() => denied.exportAudit({ method: 'GET', query: { format: 'csv' } } as any, reply as any)).toThrow(ForbiddenException);
      const admin = { requireAdmin: jest.fn().mockReturnValue({ user_id: 'owner' }) };
      const controller = new SystemController(system, admin as any);
      expect(controller.verifyAudit({ method: 'GET', query: {} } as any)).toMatchObject({ status: 'intact' });
      controller.exportAudit({ method: 'GET', query: { format: 'csv', from: today() } } as any, reply as any);
      expect(reply.header).toHaveBeenCalledWith('Content-Disposition', expect.stringMatching(/^attachment; filename="vaultback-audit-.+\.csv"$/));
      const exported = rows().find(row => row.action === 'audit.export');
      expect(JSON.parse(exported.metadata_json)).toMatchObject({ format: 'csv', from: today(), rows: 2 });
      expect(system.verifyAudit().status).toBe('intact');
    });
  });

  describe('interceptor', () => {
    const handler = () => undefined;
    Reflect.defineMetadata(AUDITED_ROUTE, { action: 'user.update', entityType: 'user' }, handler);
    const plain = () => undefined;
    const contextFor = (request: any, target: any = handler) => ({ getType: () => 'http', getHandler: () => target, switchToHttp: () => ({ getRequest: () => request }) }) as any;
    const request = (extra: any = {}) => ({ method: 'PATCH', ip: '203.0.113.9', params: { id: 'user-2' }, routeOptions: { url: '/api/auth/users/:id' }, body: { password: 'secret-password-1' }, ...extra });
    let session: any;
    const interceptor = () => new AuditInterceptor(new Reflector(), store, { getSession: () => session } as any);
    beforeEach(() => { session = { user_id: 'owner', username: 'owner' }; });

    it('records actor, IP, route and success without the request body', async () => {
      await lastValueFrom(interceptor().intercept(contextFor(request()), { handle: () => of({ ok: true }) }));
      const row = rows().find(item => item.action === 'user.update');
      expect(row).toMatchObject({ user_id: 'owner', ip: '203.0.113.9', outcome: 'success', entity_type: 'user', entity_id: 'user-2' });
      expect(JSON.parse(row.metadata_json)).toEqual({ method: 'PATCH', route: '/api/auth/users/:id' });
      expect(JSON.stringify(rows())).not.toContain('secret-password-1');
    });

    it('records a failure with its status', async () => {
      await expect(lastValueFrom(interceptor().intercept(contextFor(request()), { handle: () => throwError(() => new BadRequestException('Username already exists')) }))).rejects.toThrow(BadRequestException);
      const row = rows().find(item => item.action === 'user.update');
      expect(row.outcome).toBe('failure');
      expect(JSON.parse(row.metadata_json)).toMatchObject({ status: 400, error: 'Username already exists' });
    });

    it('does not duplicate a row the handler wrote itself, and fills in its IP', async () => {
      await lastValueFrom(interceptor().intercept(contextFor(request()), { handle: () => of(system.audit('owner', 'user.update.detailed', 'user', 'user-2', { role: 'viewer' })) }));
      expect(rows().filter(item => item.action === 'user.update')).toHaveLength(0);
      expect(rows().find(item => item.action === 'user.update.detailed').ip).toBe('203.0.113.9');
    });

    it('skips unauthenticated failures but records forbidden ones', async () => {
      session = null;
      await expect(lastValueFrom(interceptor().intercept(contextFor(request()), { handle: () => throwError(() => new UnauthorizedException('Login required')) }))).rejects.toThrow(UnauthorizedException);
      expect(rows().filter(item => item.action === 'user.update')).toHaveLength(0);
      session = { user_id: 'owner', username: 'owner' };
      await expect(lastValueFrom(interceptor().intercept(contextFor(request()), { handle: () => throwError(() => new ForbiddenException('Administrator permission required')) }))).rejects.toThrow(ForbiddenException);
      expect(rows().filter(item => item.action === 'user.update').map(item => item.outcome)).toEqual(['failure']);
    });

    it('leaves routes without @Audited alone', async () => {
      const before = rows().length;
      await lastValueFrom(interceptor().intercept(contextFor(request({ method: 'GET' }), plain), { handle: () => of({}) }));
      expect(rows()).toHaveLength(before);
    });
  });

  it('records user creation, role and password changes and deletion with the actor and without the password', async () => {
    const auth = new AuthService(store);
    const user = await auth.createUser('operator-one', 'operator-password-1', 'operator', 'owner');
    await auth.updateUser(user.id, undefined, 'replacement-password-1', 'viewer', 'owner');
    auth.deleteUser(user.id, 'owner');
    const metadata = (action: string) => { const row = rows().find(item => item.action === action); expect(row).toMatchObject({ user_id: 'owner', entity_type: 'user', entity_id: user.id }); return JSON.parse(row.metadata_json); };
    expect(metadata('user.create')).toEqual({ username: 'operator-one', role: 'operator' });
    expect(metadata('user.update')).toEqual({ username: 'operator-one', role: 'viewer', previousRole: 'operator', passwordChanged: true, sessionsEnded: true, apiTokensRevoked: 0 });
    expect(metadata('user.delete')).toEqual({ username: 'operator-one', role: 'viewer' });
    expect(JSON.stringify(rows())).not.toMatch(/operator-password-1|replacement-password-1/);
    expect(system.verifyAudit().status).toBe('intact');
  }, 30000);

  it('names an audit action on every mutating route and every download', () => {
    const controllers = [AuthController, BackupController, ExecutionController, RecoveryController, StorageController, AssetCacheController, SystemController, RealtimeController, HealthController, AppController];
    const missing: string[] = []; let checked = 0;
    for (const controller of controllers) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const fn = (controller.prototype as any)[name];
        if (typeof fn !== 'function' || name === 'constructor') continue;
        const method = Reflect.getMetadata('method', fn);
        if (method === undefined) continue;
        const routePath = String(Reflect.getMetadata('path', fn));
        if (method === RequestMethod.GET && !/(download|\/file)$/.test(routePath)) continue;
        checked++;
        if (!Reflect.getMetadata(AUDITED_ROUTE, fn)) missing.push(`${controller.name}.${name} (${routePath})`);
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(missing).toEqual([]);
  });
});
