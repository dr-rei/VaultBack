import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/auth/auth.service';
import { AuthController } from '../src/auth/auth.controller';
import { hashSessionToken } from '../src/common/session-token';

// Logins and user changes run bcrypt with cost 12, which is slow under Jest on a loaded machine.
jest.setTimeout(60000);

describe('AuthService', () => {
  let directory: string; let previous: string | undefined; let previousLimit: string | undefined; let store: DatabaseService; let auth: AuthService;
  let ownerToken: string;
  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousLimit = process.env.MAX_LOGIN_SESSIONS_PER_USER;
    delete process.env.MAX_LOGIN_SESSIONS_PER_USER;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-auth-service-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    auth = new AuthService(store);
    ownerToken = (await auth.setup('owner', 'owner-password-123')).id;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    store.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    if (previousLimit === undefined) delete process.env.MAX_LOGIN_SESSIONS_PER_USER; else process.env.MAX_LOGIN_SESSIONS_PER_USER = previousLimit;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const request = (token?: string, csrf?: string, method = 'GET') => ({ cookies: token ? { vb_session: token } : {}, headers: csrf ? { 'x-csrf-token': csrf } : {}, method, query: {} } as any);
  const sessionCount = (userId: string) => Number((store.db.prepare('SELECT COUNT(*) as count FROM sessions WHERE user_id = ?').get(userId) as any).count);
  const auditRows = (action: string) => store.db.prepare('SELECT user_id as userId, entity_id as entityId, metadata_json as metadataJson FROM audit_logs WHERE action = ? ORDER BY created_at').all(action) as any[];

  describe('login', () => {
    it('creates a session for valid credentials, records the login and audits it without the password', async () => {
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const session = await auth.login('operator-one', 'operator-password-1', { ip: '203.0.113.7' });
      expect(session.id).toEqual(expect.any(String));
      expect(auth.getSession(request(session.id))).toMatchObject({ user_id: user.id, role: 'operator' });
      expect(auth.listUsers().find((item: any) => item.id === user.id).lastLoginAt).toEqual(expect.any(String));
      const rows = auditRows('auth.login');
      expect(rows).toHaveLength(1);
      expect(rows[0].userId).toBe(user.id);
      expect(JSON.parse(rows[0].metadataJson)).toMatchObject({ ip: '203.0.113.7' });
      expect(rows[0].metadataJson).not.toContain('operator-password-1');
    });

    it('rejects a wrong password and an unknown user with the same error and audits both without the password', async () => {
      await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const wrong = await auth.login('operator-one', 'wrong-password-123', { ip: '198.51.100.1' }).catch(error => error);
      const unknown = await auth.login('nobody-here', 'wrong-password-123', { ip: '198.51.100.1' }).catch(error => error);
      expect(wrong).toBeInstanceOf(UnauthorizedException);
      expect(unknown).toBeInstanceOf(UnauthorizedException);
      expect(unknown.message).toBe(wrong.message);
      const rows = auditRows('auth.login_failed');
      expect(rows).toHaveLength(2);
      expect(rows.map(row => JSON.parse(row.metadataJson).username)).toEqual(['operator-one', 'nobody-here']);
      for (const row of rows) expect(row.metadataJson).not.toContain('wrong-password-123');
    });

    it('runs a bcrypt comparison for unknown users so timing does not reveal valid usernames', async () => {
      const compare = jest.spyOn(bcrypt, 'compare');
      await expect(auth.login('nobody-here', 'some-password-123')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(compare).toHaveBeenCalledTimes(1);
    });
  });

  describe('per-account lockout', () => {
    it('locks the account after repeated failures, rejects even the right password while locked, and audits the lockout', async () => {
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      for (let attempt = 0; attempt < AuthService.LOCKOUT_THRESHOLD; attempt++) await expect(auth.login('operator-one', 'wrong-password-123')).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(auth.login('operator-one', 'operator-password-1')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(sessionCount(user.id)).toBe(0);
      expect(auth.listUsers().find((item: any) => item.id === user.id).lockedUntil).toEqual(expect.any(String));
      expect(auditRows('auth.account_locked')).toHaveLength(1);
      expect(JSON.parse(auditRows('auth.login_failed').at(-1).metadataJson)).toMatchObject({ reason: 'locked' });
    });

    it('doubles the lock duration for each further failure after a lock expires', async () => {
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      for (let attempt = 0; attempt < AuthService.LOCKOUT_THRESHOLD; attempt++) await auth.login('operator-one', 'wrong-password-123').catch(() => undefined);
      const lockMs = (row: any) => Date.parse(row.locked_until) - Date.parse(row.last_failed_login_at);
      const first = store.db.prepare('SELECT locked_until, last_failed_login_at FROM users WHERE id = ?').get(user.id) as any;
      store.db.prepare('UPDATE users SET locked_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), user.id);
      await auth.login('operator-one', 'wrong-password-123').catch(() => undefined);
      const second = store.db.prepare('SELECT locked_until, last_failed_login_at FROM users WHERE id = ?').get(user.id) as any;
      expect(lockMs(second)).toBe(lockMs(first) * 2);
    });

    it('lets an administrator unlock the account, which is audited, and a success resets the counter', async () => {
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      for (let attempt = 0; attempt < AuthService.LOCKOUT_THRESHOLD; attempt++) await auth.login('operator-one', 'wrong-password-123').catch(() => undefined);
      const owner = auth.getSession(request(ownerToken))!;
      expect(auth.unlockUser(user.id, owner.user_id)).toMatchObject({ ok: true, username: 'operator-one' });
      expect(auditRows('auth.account_unlocked')).toEqual([expect.objectContaining({ userId: owner.user_id, entityId: user.id })]);
      await expect(auth.login('operator-one', 'operator-password-1')).resolves.toHaveProperty('id');
      const row = store.db.prepare('SELECT failed_login_count as count, locked_until as lockedUntil FROM users WHERE id = ?').get(user.id) as any;
      expect(row).toEqual({ count: 0, lockedUntil: null });
    });

    it('exposes unlock only to administrators with a CSRF token', async () => {
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const controller = new AuthController(auth, { disconnectUser: jest.fn(), publish: jest.fn() } as any);
      const operator = await auth.login('operator-one', 'operator-password-1');
      expect(() => controller.unlockUser(request(operator.id, operator.csrfToken, 'POST'), user.id)).toThrow(ForbiddenException);
      const owner = auth.getSession(request(ownerToken))!;
      expect(() => controller.unlockUser(request(ownerToken, undefined, 'POST'), user.id)).toThrow(UnauthorizedException);
      expect(controller.unlockUser(request(ownerToken, owner.csrf_token, 'POST'), user.id)).toMatchObject({ ok: true });
    });
  });

  describe('sessions', () => {
    it('stores only a SHA-256 of the session token and still finds the session from the cookie', async () => {
      const row = store.db.prepare('SELECT id FROM sessions').get() as { id: string };
      expect(row.id).toBe(hashSessionToken(ownerToken));
      expect(row.id).not.toBe(ownerToken);
      expect(auth.getSession(request(ownerToken))).toMatchObject({ username: 'owner' });
      expect(auth.getSession(request(row.id))).toBeNull();
    });

    it('hashes raw session IDs left by an older version so existing cookies keep working', async () => {
      const owner = auth.getSession(request(ownerToken))!;
      const legacy = crypto.randomBytes(32).toString('base64url');
      store.db.prepare('INSERT INTO sessions (id, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(legacy, owner.user_id, 'csrf', new Date(Date.now() + 3600000).toISOString(), store.now());
      store.onModuleDestroy(); store = new DatabaseService(); await store.onModuleInit(); auth = new AuthService(store);
      const ids = (store.db.prepare('SELECT id FROM sessions').all() as any[]).map(row => row.id);
      expect(ids).not.toContain(legacy);
      expect(ids).toContain(hashSessionToken(legacy));
      expect(ids.every(id => /^[a-f0-9]{64}$/.test(id))).toBe(true);
      expect(auth.getSession(request(legacy))).toMatchObject({ user_id: owner.user_id });
      expect(auth.getSession(request(ownerToken))).toMatchObject({ user_id: owner.user_id });
    });

    it('marks the current session in the session list', async () => {
      await auth.login('owner', 'owner-password-123');
      const list = auth.listActiveSessions(request(ownerToken));
      expect(list.items.filter((item: any) => item.isCurrent)).toHaveLength(1);
      expect(list.total).toBe(2);
      expect(list.rateLimit).toMatchObject({ authenticationEnabled: true });
    });

    it('evicts the oldest sessions when the per-user session limit is reached', async () => {
      process.env.MAX_LOGIN_SESSIONS_PER_USER = '2';
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const first = await auth.login('operator-one', 'operator-password-1');
      store.db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', hashSessionToken(first.id!));
      const second = await auth.login('operator-one', 'operator-password-1');
      const third = await auth.login('operator-one', 'operator-password-1');
      expect(sessionCount(user.id)).toBe(2);
      expect(auth.getSession(request(first.id))).toBeNull();
      expect(auth.getSession(request(second.id))).not.toBeNull();
      expect(auth.getSession(request(third.id))).not.toBeNull();
    });

    it('ends the session on logout and audits it', async () => {
      const owner = auth.getSession(request(ownerToken))!;
      auth.logout(request(ownerToken));
      expect(auth.getSession(request(ownerToken))).toBeNull();
      expect(auditRows('auth.logout')).toEqual([expect.objectContaining({ userId: owner.user_id })]);
    });

    it('forces logout of one user and refuses non-primary administrators acting on administrators', async () => {
      const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const admin = await auth.createUser('admin-two', 'admin-password-123', 'admin');
      await auth.login('operator-one', 'operator-password-1');
      await auth.login('admin-two', 'admin-password-123');
      expect(auth.forceLogoutUser(operator.id, admin.id)).toMatchObject({ ok: true, sessionsClosed: 1 });
      expect(sessionCount(operator.id)).toBe(0);
      const ownerId = auth.getSession(request(ownerToken))!.user_id;
      expect(() => auth.forceLogoutUser(ownerId, admin.id)).toThrow(ForbiddenException);
      expect(() => auth.forceLogoutEveryone(admin.id)).toThrow(ForbiddenException);
      expect(auth.forceLogoutUser(admin.id, ownerId)).toMatchObject({ sessionsClosed: 1 });
    });

    it('ends every session of a user whose password changes', async () => {
      const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const session = await auth.login('operator-one', 'operator-password-1');
      await auth.updateUser(user.id, undefined, 'replacement-password-1', undefined);
      expect(auth.getSession(request(session.id))).toBeNull();
    });
  });

  describe('role checks', () => {
    it('denies administrator and operator routes to lower roles and requires CSRF for writes', async () => {
      await auth.createUser('viewer-one', 'viewer-password-1', 'viewer');
      await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const viewer = await auth.login('viewer-one', 'viewer-password-1');
      const operator = await auth.login('operator-one', 'operator-password-1');
      expect(() => auth.requireAdmin(request(viewer.id))).toThrow(ForbiddenException);
      expect(() => auth.requireOperator(request(viewer.id))).toThrow(ForbiddenException);
      expect(() => auth.requireAdmin(request(operator.id))).toThrow(ForbiddenException);
      expect(auth.requireOperator(request(operator.id))).toMatchObject({ role: 'operator' });
      expect(() => auth.requireOperator(request(operator.id, 'wrong', 'POST'))).toThrow(UnauthorizedException);
      expect(auth.requireOperator(request(operator.id, operator.csrfToken, 'POST'))).toMatchObject({ role: 'operator' });
      expect(() => auth.requireSession(request())).toThrow(UnauthorizedException);
    });
  });

  describe('partial user updates', () => {
    it('keeps the current role, username and password when they are omitted', async () => {
      const user = await auth.createUser('viewer-one', 'viewer-password-1', 'viewer');
      await expect(auth.updateUser(user.id, 'viewer-renamed', undefined, undefined)).resolves.toMatchObject({ username: 'viewer-renamed', role: 'viewer' });
      await expect(auth.updateUser(user.id, undefined, undefined, 'operator')).resolves.toMatchObject({ username: 'viewer-renamed', role: 'operator' });
      await expect(auth.login('viewer-renamed', 'viewer-password-1')).resolves.toHaveProperty('id');
    });

    it('applies a partial PATCH body through the controller without changing omitted fields', async () => {
      const user = await auth.createUser('viewer-one', 'viewer-password-1', 'viewer');
      const controller = new AuthController(auth, { disconnectUser: jest.fn(), publish: jest.fn() } as any);
      jest.spyOn(auth, 'requireAdmin').mockReturnValue({ user_id: 'admin' } as any);
      await expect(controller.updateUser({} as any, user.id, { username: 'viewer-two' } as any)).resolves.toMatchObject({ username: 'viewer-two', role: 'viewer' });
      await expect(controller.updateUser({} as any, user.id, { role: 'operator' } as any)).resolves.toMatchObject({ username: 'viewer-two', role: 'operator' });
    });
  });
});
