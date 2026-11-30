import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/auth/auth.service';
import { AuthController } from '../src/auth/auth.controller';
import { RealtimeController } from '../src/system/realtime.controller';
import { apiTokenMaxLifetimeDays } from '../src/common/app-config';
import { hashSessionToken } from '../src/common/session-token';

// Every user and password check runs bcrypt with cost 12.
jest.setTimeout(60000);

describe('API tokens', () => {
  let directory: string; let previous: string | undefined; let previousMax: string | undefined; let previousMfa: string | undefined;
  let store: DatabaseService; let auth: AuthService; let ownerSession: { id: string; csrfToken: string };
  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousMax = process.env.API_TOKEN_MAX_LIFETIME_DAYS; previousMfa = process.env.MFA_REQUIRED_FOR_ADMINS;
    delete process.env.API_TOKEN_MAX_LIFETIME_DAYS; delete process.env.MFA_REQUIRED_FOR_ADMINS;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-api-tokens-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    auth = new AuthService(store);
    ownerSession = await auth.setup('owner', 'owner-password-123') as any;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    store.onModuleDestroy();
    for (const [key, value] of [['DATA_DIR', previous], ['API_TOKEN_MAX_LIFETIME_DAYS', previousMax], ['MFA_REQUIRED_FOR_ADMINS', previousMfa]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const ownerId = () => (store.db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as any).id as string;
  const bearer = (token: string, method = 'GET', extraHeaders: Record<string, string> = {}) => ({ cookies: {}, headers: { authorization: `Bearer ${token}`, ...extraHeaders }, method, query: {}, ip: '203.0.113.9' } as any);
  const cookie = (session: { id: string; csrfToken: string }, method = 'GET') => ({ cookies: { vb_session: session.id }, headers: method === 'GET' ? {} : { 'x-csrf-token': session.csrfToken }, method, query: {}, ip: '203.0.113.9' } as any);
  const auditRows = (action: string) => store.db.prepare('SELECT user_id as userId, entity_id as entityId, metadata_json as metadataJson FROM audit_logs WHERE action = ? ORDER BY sequence').all(action) as any[];
  const create = (userId: string, scope: string, extra: Record<string, unknown> = {}) => auth.createApiToken(userId, { name: `${scope} token`, scope, expiresInDays: 30, password: 'owner-password-123', ...extra } as any);

  it('stores only a SHA-256 hash with a recognizable prefix and shows the token once', async () => {
    const created = await create(ownerId(), 'admin');
    expect(created.token).toMatch(/^vbt_[A-Za-z0-9_-]{43}$/);
    const row = store.db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(created.id) as any;
    expect(row.token_hash).toBe(hashSessionToken(created.token));
    expect(JSON.stringify(row)).not.toContain(created.token);
    expect(row.token_prefix).toBe(created.token.slice(0, 12));
    expect(row.expires_at).toEqual(expect.any(String));
    const listed = auth.listApiTokens(ownerId(), 'admin');
    expect(listed.items).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.token);
    expect(listed.items[0]).toMatchObject({ id: created.id, name: 'admin token', scope: 'admin', status: 'active', tokenPrefix: created.token.slice(0, 12) });
    const audit = auditRows('auth.token_created');
    expect(audit).toHaveLength(1);
    expect(audit[0].metadataJson).not.toContain(created.token);
    expect(audit[0].metadataJson).not.toContain('owner-password-123');
  });

  it('authenticates a bearer token without CSRF and keeps CSRF for cookie sessions', async () => {
    const created = await create(ownerId(), 'operate');
    const session = auth.requireOperator(bearer(created.token, 'POST'));
    expect(session).toMatchObject({ user_id: ownerId(), role: 'operator', auth_type: 'api_token', token_id: created.id });
    expect(() => auth.requireOperator({ ...cookie(ownerSession, 'POST'), headers: {} } as any)).toThrow(UnauthorizedException);
    expect(auth.requireOperator(cookie(ownerSession, 'POST'))).toMatchObject({ role: 'admin' });
  });

  it('requires a password, an allowed scope and an expiry within the configured maximum', async () => {
    await expect(create(ownerId(), 'admin', { password: 'wrong-password-123' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(create(ownerId(), 'everything')).rejects.toBeInstanceOf(BadRequestException);
    await expect(create(ownerId(), 'admin', { expiresInDays: undefined })).rejects.toBeInstanceOf(BadRequestException);
    await expect(create(ownerId(), 'admin', { expiresInDays: 0 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(create(ownerId(), 'admin', { expiresInDays: apiTokenMaxLifetimeDays() + 1 })).rejects.toBeInstanceOf(BadRequestException);
    process.env.API_TOKEN_MAX_LIFETIME_DAYS = '7';
    await expect(create(ownerId(), 'admin', { expiresInDays: 8 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(create(ownerId(), 'admin', { expiresInDays: 7 })).resolves.toMatchObject({ scope: 'admin' });
  });

  it('cannot create a token above the owner role', async () => {
    const viewer = await auth.createUser('viewer-one', 'viewer-password-1', 'viewer');
    await expect(auth.createApiToken(viewer.id, { name: 'too much', scope: 'operate', expiresInDays: 30, password: 'viewer-password-1' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(auth.createApiToken(viewer.id, { name: 'read', scope: 'read', expiresInDays: 30, password: 'viewer-password-1' })).resolves.toMatchObject({ scope: 'read' });
  });

  it('denies actions beyond the token scope', async () => {
    const read = await create(ownerId(), 'read');
    expect(auth.requireSession(bearer(read.token))).toMatchObject({ role: 'viewer' });
    expect(() => auth.requireOperator(bearer(read.token, 'POST'))).toThrow(ForbiddenException);
    expect(() => auth.requireSession(bearer(read.token, 'POST'), true)).toThrow(ForbiddenException);
    const operate = await create(ownerId(), 'operate');
    expect(auth.requireOperator(bearer(operate.token, 'POST'))).toMatchObject({ role: 'operator' });
    expect(() => auth.requireAdmin(bearer(operate.token))).toThrow(ForbiddenException);
    const admin = await create(ownerId(), 'admin');
    expect(auth.requireAdmin(bearer(admin.token, 'POST'))).toMatchObject({ role: 'admin' });
  });

  it('refuses revoked, expired, unknown and malformed tokens with one message', async () => {
    const revoked = await create(ownerId(), 'admin');
    auth.revokeApiToken(revoked.id, ownerId());
    const expired = await create(ownerId(), 'admin');
    store.db.prepare('UPDATE api_tokens SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), expired.id);
    const errors = [revoked.token, expired.token, `vbt_${'A'.repeat(43)}`, 'not-a-token'].map(token => { try { auth.requireSession(bearer(token)); return null; } catch (error) { return error as Error; } });
    for (const error of errors) expect(error).toBeInstanceOf(UnauthorizedException);
    expect(new Set(errors.map(error => error?.message)).size).toBe(1);
    expect(auth.getSession(bearer(revoked.token))).toBeNull();
    const rejected = auditRows('auth.token_rejected');
    expect(rejected.map(row => JSON.parse(row.metadataJson).reason).sort()).toEqual(['expired', 'revoked']);
    expect(auditRows('auth.token_revoked')).toHaveLength(1);
    expect(auth.listApiTokens(ownerId(), 'admin').items.map((item: any) => item.status).sort()).toEqual(['expired', 'revoked']);
  });

  it('never exceeds the owner current role after a downgrade', async () => {
    const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
    const token = await auth.createApiToken(operator.id, { name: 'ci', scope: 'operate', expiresInDays: 30, password: 'operator-password-1' });
    expect(auth.requireOperator(bearer(token.token, 'POST'))).toMatchObject({ role: 'operator' });
    await auth.updateUser(operator.id, undefined, undefined, 'viewer', ownerId());
    expect(auth.requireSession(bearer(token.token))).toMatchObject({ role: 'viewer' });
    expect(() => auth.requireOperator(bearer(token.token, 'POST'))).toThrow(ForbiddenException);
  });

  it('revokes the owner tokens when the password changes and removes them with the user', async () => {
    const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
    const first = await auth.createApiToken(operator.id, { name: 'ci', scope: 'operate', expiresInDays: 30, password: 'operator-password-1' });
    await auth.updateUser(operator.id, undefined, 'operator-password-2', undefined, ownerId());
    expect(auth.getSession(bearer(first.token))).toBeNull();
    const second = await auth.createApiToken(operator.id, { name: 'ci-2', scope: 'read', expiresInDays: 30, password: 'operator-password-2' });
    auth.deleteUser(operator.id, ownerId());
    expect(auth.getSession(bearer(second.token))).toBeNull();
    expect(Number((store.db.prepare('SELECT COUNT(*) as count FROM api_tokens WHERE user_id = ?').get(operator.id) as any).count)).toBe(0);
  });

  it('updates last use at most once per interval and audits that use', async () => {
    const created = await create(ownerId(), 'read');
    auth.requireSession(bearer(created.token));
    auth.requireSession(bearer(created.token));
    const row = store.db.prepare('SELECT last_used_at, last_used_ip FROM api_tokens WHERE id = ?').get(created.id) as any;
    expect(row.last_used_at).toEqual(expect.any(String));
    expect(row.last_used_ip).toBe('203.0.113.9');
    expect(auditRows('auth.token_used')).toHaveLength(1);
    store.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(new Date(Date.now() - AuthService.API_TOKEN_USE_INTERVAL_MS - 1000).toISOString(), created.id);
    auth.requireSession(bearer(created.token));
    expect(auditRows('auth.token_used')).toHaveLength(2);
  });

  it('lets owners revoke their own tokens and limits who revokes another user token', async () => {
    const admin2 = await auth.createUser('admin-two', 'admin-two-password', 'admin');
    const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
    const ownerToken = await create(ownerId(), 'admin');
    const admin2Token = await auth.createApiToken(admin2.id, { name: 'a2', scope: 'admin', expiresInDays: 30, password: 'admin-two-password' });
    const operatorToken = await auth.createApiToken(operator.id, { name: 'op', scope: 'operate', expiresInDays: 30, password: 'operator-password-1' });
    expect(() => auth.revokeApiToken(ownerToken.id, operator.id)).toThrow();
    expect(() => auth.revokeApiToken(ownerToken.id, admin2.id)).toThrow(ForbiddenException);
    expect(auth.revokeApiToken(operatorToken.id, admin2.id)).toMatchObject({ ok: true });
    expect(auth.revokeApiToken(admin2Token.id, ownerId())).toMatchObject({ ok: true });
    expect(auth.listApiTokens(operator.id, 'operator').items.every((item: any) => item.userId === operator.id)).toBe(true);
    expect(auth.listApiTokens(ownerId(), 'admin').items).toHaveLength(3);
  });

  it('keeps tokens away from the event stream and from token and account management routes', async () => {
    const created = await create(ownerId(), 'admin');
    const realtime = { setSessionValidator: jest.fn(), registerSnapshotProvider: jest.fn(), connect: jest.fn(), disconnectUser: jest.fn(), publish: jest.fn() } as any;
    const events = new RealtimeController(realtime, auth, {} as any);
    expect(() => events.events(bearer(created.token), { hijack: jest.fn(), raw: {} } as any)).toThrow(ForbiddenException);
    expect(realtime.connect).not.toHaveBeenCalled();
    const controller = new AuthController(auth, realtime);
    await expect(controller.createApiToken(bearer(created.token, 'POST'), { name: 'x', scope: 'read', expiresInDays: 1, password: 'owner-password-123' } as any)).rejects.toBeInstanceOf(ForbiddenException);
    expect(() => controller.listApiTokens(bearer(created.token))).toThrow(ForbiddenException);
    await expect(controller.createUser(bearer(created.token, 'POST'), { username: 'sneaky', password: 'sneaky-password-1', role: 'admin' } as any)).rejects.toBeInstanceOf(ForbiddenException);
    expect(controller.me(bearer(created.token))).toMatchObject({ username: 'owner', role: 'admin', csrfToken: null, authType: 'api_token' });
    const browser = await controller.createApiToken(cookie(ownerSession, 'POST'), { name: 'from ui', scope: 'read', expiresInDays: 1, password: 'owner-password-123' } as any);
    expect(browser.token).toMatch(/^vbt_/);
  });

  it('keeps the administrator MFA requirement for administrator tokens', async () => {
    const created = await create(ownerId(), 'admin');
    process.env.MFA_REQUIRED_FOR_ADMINS = 'true';
    expect(() => auth.requireAdmin(bearer(created.token))).toThrow(ForbiddenException);
  });

  it('keeps the administrator MFA requirement for an administrator operate-scope token', async () => {
    const created = await create(ownerId(), 'operate');
    process.env.MFA_REQUIRED_FOR_ADMINS = 'true';
    // The token runs as an operator, but its owner is an administrator without MFA.
    expect(() => auth.requireOperator(bearer(created.token, 'POST'))).toThrow(ForbiddenException);
    // A real operator's token is unaffected.
    const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
    const operatorToken = await auth.createApiToken(operator.id, { name: 'ci', scope: 'operate', expiresInDays: 30, password: 'operator-password-1' });
    expect(auth.requireOperator(bearer(operatorToken.token, 'POST'))).toMatchObject({ role: 'operator' });
  });
});
