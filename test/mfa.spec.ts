import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/auth/auth.service';
import { AuthController } from '../src/auth/auth.controller';
import { base32Decode, base32Encode, hotp, otpauthUri, totpCode, totpStep, verifyTotp } from '../src/auth/totp';
import { rateLimitBucket } from '../src/common/rate-limit-policy';

// Logins and user changes run bcrypt with cost 12, which is slow under Jest on a loaded machine.
jest.setTimeout(60000);

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 appendix B test secret for SHA1, as base32.
  const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));

  it('round-trips base32 and matches the RFC 6238 SHA1 test vectors (last six digits)', () => {
    expect(base32Decode(secret).toString('ascii')).toBe('12345678901234567890');
    expect(base32Decode(secret.toLowerCase())).toEqual(base32Decode(secret));
    expect(totpCode(secret, totpStep(59 * 1000))).toBe('287082');
    expect(totpCode(secret, totpStep(1111111109 * 1000))).toBe('081804');
    expect(totpCode(secret, totpStep(1234567890 * 1000))).toBe('005924');
    expect(totpCode(secret, totpStep(2000000000 * 1000))).toBe('279037');
    expect(hotp(Buffer.from('12345678901234567890'), 0)).toBe('755224');
  });

  it('accepts one step of drift either way, refuses older steps and replays of the last used step', () => {
    const now = 1111111109 * 1000; const step = totpStep(now);
    expect(verifyTotp(secret, totpCode(secret, step), now)).toBe(step);
    expect(verifyTotp(secret, totpCode(secret, step - 1), now)).toBe(step - 1);
    expect(verifyTotp(secret, totpCode(secret, step + 1), now)).toBe(step + 1);
    expect(verifyTotp(secret, totpCode(secret, step - 2), now)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, step + 2), now)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, step), now, step)).toBeNull();
    expect(verifyTotp(secret, totpCode(secret, step), now, step - 1)).toBe(step);
    expect(verifyTotp(secret, 'abcdef', now)).toBeNull();
    expect(verifyTotp(secret, '12345', now)).toBeNull();
  });

  it('builds an otpauth URI that authenticator apps understand', () => {
    const uri = otpauthUri('VaultBack', 'admin', secret);
    expect(uri.startsWith('otpauth://totp/VaultBack:admin?')).toBe(true);
    const params = new URL(uri).searchParams;
    expect(params.get('secret')).toBe(secret);
    expect(params.get('issuer')).toBe('VaultBack');
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
    expect(params.get('algorithm')).toBe('SHA1');
  });
});

describe('Admin MFA', () => {
  let directory: string; let previous: string | undefined; let previousRequired: string | undefined; let previousKey: string | undefined;
  let store: DatabaseService; let auth: AuthService; let controller: AuthController;
  let realtime: { disconnectUser: jest.Mock; publish: jest.Mock; disconnectAll: jest.Mock };
  let ownerToken: string; let ownerCsrf: string; let ownerId: string;

  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousRequired = process.env.MFA_REQUIRED_FOR_ADMINS; previousKey = process.env.APP_ENCRYPTION_KEY;
    delete process.env.MFA_REQUIRED_FOR_ADMINS; delete process.env.APP_ENCRYPTION_KEY;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-mfa-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    auth = new AuthService(store);
    realtime = { disconnectUser: jest.fn(), publish: jest.fn(), disconnectAll: jest.fn() };
    controller = new AuthController(auth, realtime as any);
    const session = await auth.setup('owner', 'owner-password-123');
    ownerToken = session.id; ownerCsrf = session.csrfToken;
    ownerId = auth.getSession(request(ownerToken))!.user_id;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    store.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    if (previousRequired === undefined) delete process.env.MFA_REQUIRED_FOR_ADMINS; else process.env.MFA_REQUIRED_FOR_ADMINS = previousRequired;
    if (previousKey === undefined) delete process.env.APP_ENCRYPTION_KEY; else process.env.APP_ENCRYPTION_KEY = previousKey;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function request(token?: string, csrf?: string, method = 'GET') {
    return { cookies: token ? { vb_session: token } : {}, headers: csrf ? { 'x-csrf-token': csrf } : {}, method, query: {}, ip: '203.0.113.9' } as any;
  }
  const reply = () => ({ setCookie: jest.fn(), clearCookie: jest.fn() } as any);
  const auditRows = (action: string) => store.db.prepare('SELECT user_id as userId, entity_id as entityId, metadata_json as metadataJson FROM audit_logs WHERE action = ? ORDER BY created_at, rowid').all(action) as any[];
  const allAuditText = () => (store.db.prepare('SELECT metadata_json as m FROM audit_logs').all() as any[]).map(row => String(row.m || '')).join('\n');

  async function enrol(userId: string, password: string) {
    const started = await auth.startMfaEnrolment(userId, password);
    const confirmed = auth.confirmMfaEnrolment(userId, totpCode(started.secret, totpStep()));
    return { secret: started.secret, uri: started.otpauthUri, recoveryCodes: confirmed.recoveryCodes };
  }

  describe('enrolment', () => {
    it('requires the current password, stores the secret encrypted and returns ten recovery codes once, stored hashed', async () => {
      await expect(auth.startMfaEnrolment(ownerId, 'wrong-password-1')).rejects.toBeInstanceOf(BadRequestException);
      const started = await auth.startMfaEnrolment(ownerId, 'owner-password-123');
      expect(started.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(started.otpauthUri).toContain(`secret=${started.secret}`);
      expect(auth.mfaStatus(ownerId)).toMatchObject({ enabled: false, pending: true });
      expect(() => auth.confirmMfaEnrolment(ownerId, '000000')).toThrow(BadRequestException);
      const confirmed = auth.confirmMfaEnrolment(ownerId, totpCode(started.secret, totpStep()));
      expect(confirmed.recoveryCodes).toHaveLength(10);
      expect(new Set(confirmed.recoveryCodes).size).toBe(10);
      for (const code of confirmed.recoveryCodes) expect(code).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
      expect(auth.mfaStatus(ownerId)).toMatchObject({ enabled: true, pending: false, recoveryCodesRemaining: 10 });

      const row = store.db.prepare('SELECT mfa_secret_enc, mfa_pending_secret_enc FROM users WHERE id = ?').get(ownerId) as any;
      expect(row.mfa_secret_enc).not.toContain(started.secret);
      expect(store.decrypt<string>(row.mfa_secret_enc)).toBe(started.secret);
      expect(row.mfa_pending_secret_enc).toBeNull();
      const hashes = (store.db.prepare('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = ?').all(ownerId) as any[]).map(item => item.code_hash).join('\n');
      for (const code of confirmed.recoveryCodes) { expect(hashes).not.toContain(code); expect(hashes).not.toContain(code.replace('-', '')); }

      expect(auditRows('auth.mfa_enrolment_started')).toHaveLength(1);
      expect(auditRows('auth.mfa_enabled')).toEqual([expect.objectContaining({ userId: ownerId, entityId: ownerId })]);
      const text = allAuditText();
      expect(text).not.toContain(started.secret);
      for (const code of confirmed.recoveryCodes) expect(text).not.toContain(code);
    });

    it('refuses to start a second enrolment while MFA is enabled', async () => {
      await enrol(ownerId, 'owner-password-123');
      await expect(auth.startMfaEnrolment(ownerId, 'owner-password-123')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('exposes enrolment routes to the signed-in user with a CSRF token, without returning the stored secret later', async () => {
      await expect(controller.startMfaEnrolment(request(ownerToken, undefined, 'POST'), { password: 'owner-password-123' } as any)).rejects.toBeInstanceOf(UnauthorizedException);
      const started = await controller.startMfaEnrolment(request(ownerToken, ownerCsrf, 'POST'), { password: 'owner-password-123' } as any);
      const confirmed = controller.confirmMfaEnrolment(request(ownerToken, ownerCsrf, 'POST'), { code: totpCode(started.secret, totpStep()) } as any);
      expect(confirmed.recoveryCodes).toHaveLength(10);
      const status = controller.mfaStatus(request(ownerToken));
      expect(JSON.stringify(status)).not.toContain(started.secret);
      expect(controller.me(request(ownerToken))).toMatchObject({ mfaEnabled: true, mfaRequired: false });
    });
  });

  describe('two-step login', () => {
    it('returns a pending token instead of a session after the password, then signs in with a TOTP code', async () => {
      const { secret } = await enrol(ownerId, 'owner-password-123');
      const first = await auth.login('owner', 'owner-password-123', { ip: '198.51.100.4' });
      expect(first).toMatchObject({ mfaRequired: true, mfaToken: expect.any(String) });
      expect((first as any).id).toBeUndefined();
      const sessionsBefore = Number((store.db.prepare('SELECT COUNT(*) as c FROM sessions WHERE user_id = ?').get(ownerId) as any).c);
      const session = await auth.completeMfaLogin((first as any).mfaToken, totpCode(secret, totpStep() + 1), { ip: '198.51.100.4' });
      expect(session.id).toEqual(expect.any(String));
      expect(Number((store.db.prepare('SELECT COUNT(*) as c FROM sessions WHERE user_id = ?').get(ownerId) as any).c)).toBe(sessionsBefore + 1);
      expect(JSON.parse(auditRows('auth.login').at(-1).metadataJson)).toMatchObject({ ip: '198.51.100.4', mfa: 'totp' });
      expect(auditRows('auth.mfa_challenge')).toHaveLength(1);
      // The pending token is single use.
      await expect(auth.completeMfaLogin((first as any).mfaToken, totpCode(secret, totpStep() + 1))).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a replayed TOTP code', async () => {
      const { secret } = await enrol(ownerId, 'owner-password-123');
      const code = totpCode(secret, totpStep() + 1);
      const first = await auth.login('owner', 'owner-password-123') as any;
      await auth.completeMfaLogin(first.mfaToken, code);
      const second = await auth.login('owner', 'owner-password-123') as any;
      await expect(auth.completeMfaLogin(second.mfaToken, code)).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('accepts each recovery code once, audits the use and reports the remaining count', async () => {
      const { recoveryCodes } = await enrol(ownerId, 'owner-password-123');
      const first = await auth.login('owner', 'owner-password-123') as any;
      const session = await auth.completeMfaLogin(first.mfaToken, recoveryCodes[3].toUpperCase().replace('-', ' '));
      expect(session.id).toEqual(expect.any(String));
      expect(JSON.parse(auditRows('auth.mfa_recovery_code_used')[0].metadataJson)).toMatchObject({ remaining: 9 });
      expect(JSON.parse(auditRows('auth.login').at(-1).metadataJson)).toMatchObject({ mfa: 'recovery_code' });
      const second = await auth.login('owner', 'owner-password-123') as any;
      await expect(auth.completeMfaLogin(second.mfaToken, recoveryCodes[3])).rejects.toBeInstanceOf(UnauthorizedException);
      expect(auth.mfaStatus(ownerId).recoveryCodesRemaining).toBe(9);
    });

    it('counts wrong codes towards the account lockout and ends the pending login', async () => {
      const { secret } = await enrol(ownerId, 'owner-password-123');
      const pending = await auth.login('owner', 'owner-password-123') as any;
      for (let attempt = 0; attempt < AuthService.LOCKOUT_THRESHOLD; attempt++) await expect(auth.completeMfaLogin(pending.mfaToken, '000000')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(auditRows('auth.account_locked')).toHaveLength(1);
      expect(JSON.parse(auditRows('auth.login_failed')[0].metadataJson)).toMatchObject({ reason: 'bad_mfa_code' });
      // Locked: neither the password step nor a correct code gets through.
      await expect(auth.login('owner', 'owner-password-123')).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(auth.completeMfaLogin(pending.mfaToken, totpCode(secret, totpStep()))).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('expires the pending token', async () => {
      const { secret } = await enrol(ownerId, 'owner-password-123');
      const pending = await auth.login('owner', 'owner-password-123') as any;
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + AuthService.MFA_PENDING_TTL_MS + 1000);
      await expect(auth.completeMfaLogin(pending.mfaToken, totpCode(secret, totpStep(now + AuthService.MFA_PENDING_TTL_MS + 1000)))).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('sets no cookie after the password step and sets it after the code step', async () => {
      const { secret } = await enrol(ownerId, 'owner-password-123');
      const passwordReply = reply();
      const pending = await controller.login(request(), { username: 'owner', password: 'owner-password-123' } as any, passwordReply);
      expect(passwordReply.setCookie).not.toHaveBeenCalled();
      expect(pending).toMatchObject({ ok: false, mfaRequired: true, mfaToken: expect.any(String) });
      expect((pending as any).csrfToken).toBeUndefined();
      const codeReply = reply();
      const done = await controller.loginMfa(request(), { mfaToken: (pending as any).mfaToken, code: totpCode(secret, totpStep() + 1) } as any, codeReply);
      expect(codeReply.setCookie).toHaveBeenCalledWith('vb_session', expect.any(String), expect.any(Object));
      expect(done).toMatchObject({ ok: true, csrfToken: expect.any(String) });
    });

    it('keeps the one-step login for users without MFA', async () => {
      await auth.createUser('operator-one', 'operator-password-1', 'operator');
      await expect(auth.login('operator-one', 'operator-password-1')).resolves.toMatchObject({ id: expect.any(String) });
    });

    it('puts the second login step in the authentication rate-limit bucket', () => {
      expect(rateLimitBucket('/api/auth/login/mfa', () => false, false)).toBe('auth');
    });
  });

  describe('disable and reset', () => {
    it('lets a user disable their own MFA with password and code, and audits failures without secrets', async () => {
      const { secret, recoveryCodes } = await enrol(ownerId, 'owner-password-123');
      await expect(auth.disableMfa(ownerId, 'wrong-password-1', totpCode(secret, totpStep() + 1))).rejects.toBeInstanceOf(BadRequestException);
      await expect(auth.disableMfa(ownerId, 'owner-password-123', '000000')).rejects.toBeInstanceOf(BadRequestException);
      expect(auditRows('auth.mfa_disable_failed')).toHaveLength(2);
      await expect(auth.disableMfa(ownerId, 'owner-password-123', totpCode(secret, totpStep() + 1))).resolves.toMatchObject({ ok: true });
      expect(auth.mfaStatus(ownerId)).toMatchObject({ enabled: false, recoveryCodesRemaining: 0 });
      expect(auditRows('auth.mfa_disabled')).toHaveLength(1);
      await expect(auth.login('owner', 'owner-password-123')).resolves.toMatchObject({ id: expect.any(String) });
      expect(allAuditText()).not.toContain(recoveryCodes[0]);
    });

    it('lets only the primary administrator reset another user\'s MFA, ending that user\'s sessions, audited', async () => {
      await auth.createUser('admin-two', 'admin-two-password', 'admin');
      const adminTwo = await auth.login('admin-two', 'admin-two-password') as any;
      const adminTwoId = auth.getSession(request(adminTwo.id))!.user_id;
      await enrol(adminTwoId, 'admin-two-password');
      await enrol(ownerId, 'owner-password-123');
      expect(() => controller.resetUserMfa(request(adminTwo.id, adminTwo.csrfToken, 'POST'), ownerId)).toThrow(ForbiddenException);
      expect(() => controller.resetUserMfa(request(ownerToken, undefined, 'POST'), adminTwoId)).toThrow(UnauthorizedException);
      expect(() => controller.resetUserMfa(request(ownerToken, ownerCsrf, 'POST'), ownerId)).toThrow(BadRequestException);
      expect(controller.resetUserMfa(request(ownerToken, ownerCsrf, 'POST'), adminTwoId)).toMatchObject({ ok: true, username: 'admin-two' });
      expect(auth.mfaStatus(adminTwoId)).toMatchObject({ enabled: false, recoveryCodesRemaining: 0 });
      expect(auth.getSession(request(adminTwo.id))).toBeNull();
      expect(realtime.disconnectUser).toHaveBeenCalledWith(adminTwoId);
      expect(auditRows('auth.mfa_reset')).toEqual([expect.objectContaining({ userId: ownerId, entityId: adminTwoId })]);
      expect(auth.listUsers().find((user: any) => user.id === ownerId).mfaEnabled).toBe(true);
      expect(auth.listUsers().find((user: any) => user.id === adminTwoId).mfaEnabled).toBe(false);
    });

    it('removes recovery codes when the user is deleted', async () => {
      const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      await enrol(operator.id, 'operator-password-1');
      auth.deleteUser(operator.id, ownerId);
      expect(Number((store.db.prepare('SELECT COUNT(*) as c FROM mfa_recovery_codes WHERE user_id = ?').get(operator.id) as any).c)).toBe(0);
    });
  });

  describe('MFA_REQUIRED_FOR_ADMINS', () => {
    it('is off by default so existing administrators keep working', () => {
      expect(() => auth.requireAdmin(request(ownerToken, ownerCsrf, 'POST'))).not.toThrow();
      expect(controller.me(request(ownerToken))).toMatchObject({ mfaEnabled: false, mfaRequired: false, mfaEnrolmentRequired: false });
    });

    it('when on, blocks administrator and operator actions for an admin without MFA but still allows enrolment', async () => {
      process.env.MFA_REQUIRED_FOR_ADMINS = 'true';
      expect(() => auth.requireAdmin(request(ownerToken))).toThrow(ForbiddenException);
      expect(() => auth.requireOperator(request(ownerToken))).toThrow(ForbiddenException);
      expect(() => auth.requireSession(request(ownerToken))).not.toThrow();
      expect(controller.me(request(ownerToken))).toMatchObject({ mfaRequired: true, mfaEnrolmentRequired: true });
      const operator = await auth.createUser('operator-one', 'operator-password-1', 'operator');
      const operatorSession = await auth.login('operator-one', 'operator-password-1') as any;
      expect(() => auth.requireOperator(request(operatorSession.id))).not.toThrow();
      expect(operator).toBeDefined();
      await enrol(ownerId, 'owner-password-123');
      expect(() => auth.requireAdmin(request(ownerToken))).not.toThrow();
    });
  });

  it('includes the stored MFA secret in the encryption-key check', async () => {
    await enrol(ownerId, 'owner-password-123');
    store.onModuleDestroy();
    fs.writeFileSync(path.join(directory, '.encryption-key'), 'f'.repeat(64));
    store = new DatabaseService(); await store.onModuleInit();
    expect(store.encryptionStatus()).toMatchObject({ status: 'error' });
  });
});
