import { BadRequestException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { FastifyRequest } from 'fastify';
import { apiTokenMaxLifetimeDays, environmentName, isProductionEnvironment, maxLoginSessionsPerUser, mfaRequiredForAdmins, rateLimitPerMinute, trustProxyDescription } from '../common/app-config';
import { hashSessionToken } from '../common/session-token';
import { DatabaseService } from '../database/database.service';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp';

export type LoginContext = { ip?: string };
export type LoginSession = { id: string; csrfToken: string; expiresAt: string; mfaRequired?: false; mfaToken?: undefined };
// Returned instead of a session when the account has two-factor authentication: no session exists until the code step.
export type MfaChallenge = { mfaRequired: true; mfaToken: string; expiresAt: string; id?: undefined; csrfToken?: undefined };
type PendingMfaLogin = { userId: string; username: string; expiresAt: number; attempts: number };
const MFA_ISSUER = 'VaultBack';
const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const MFA_REQUIRED_MESSAGE = 'Two-factor authentication is required for administrators. Enrol under Settings, Security.';
const INVALID_CREDENTIALS = 'Invalid credentials. Repeated failures temporarily lock the account.';

// API tokens: `vbt_` plus 32 random bytes (base64url). Only the SHA-256 is stored. A scope caps the token at a
// role, and the token never exceeds its owner's current role. Tokens are sent as `Authorization: Bearer`, which
// a browser never adds cross-site, so token requests need no CSRF token.
export type ApiTokenScope = 'read' | 'operate' | 'admin';
export const API_TOKEN_SCOPES: readonly ApiTokenScope[] = ['read', 'operate', 'admin'];
export const API_TOKEN_PREFIX = 'vbt_';
const API_TOKEN_SCOPE_ROLE: Record<ApiTokenScope, string> = { read: 'viewer', operate: 'operator', admin: 'admin' };
const ROLE_RANK: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
const INVALID_API_TOKEN = 'Invalid, expired or revoked API token';
const BROWSER_SESSION_REQUIRED = 'This action needs a signed-in browser session; API tokens cannot use it.';
const MAX_ACTIVE_API_TOKENS_PER_USER = 25;

export type AuthSession = {
  id: string; user_id: string; csrf_token: string; username: string; role: string; mfa_enabled_at: string | null;
  expires_at?: string; created_at?: string;
  auth_type: 'session' | 'api_token'; token_id?: string; token_scope?: ApiTokenScope;
  // For API tokens: the owner's current role. The MFA requirement follows the owner, not the token's reduced role.
  owner_role?: string;
};
export type RequireSessionOptions = { browserOnly?: boolean };
export type CreateApiTokenInput = { name?: string; scope?: string; expiresInDays?: number; password?: string };

@Injectable()
export class AuthService {
  // Failed logins before an account locks; each further failure after a lock doubles the lock, up to the maximum.
  static readonly LOCKOUT_THRESHOLD = 5;
  static readonly LOCKOUT_BASE_MS = 60 * 1000;
  static readonly LOCKOUT_MAX_MS = 60 * 60 * 1000;
  // Failure counts older than this start again from zero.
  static readonly LOCKOUT_RESET_MS = 24 * 60 * 60 * 1000;
  // The password step of a two-factor login is valid this long, for at most this many code attempts.
  static readonly MFA_PENDING_TTL_MS = 5 * 60 * 1000;
  static readonly MFA_PENDING_MAX_ATTEMPTS = 5;
  private dummyHash?: Promise<string>;
  // Pending two-factor logins live in memory only (keyed by SHA-256 of the token): after a restart the user enters the password again.
  private readonly pendingMfaLogins = new Map<string, PendingMfaLogin>();
  // Last use of a token is written (and audited) at most once per interval; a rejected known token is audited at most once per interval.
  static readonly API_TOKEN_USE_INTERVAL_MS = 5 * 60 * 1000;
  private readonly apiTokenRejections = new Map<string, number>();

  constructor(private readonly store: DatabaseService) {}

  private audit(userId: string | null, action: string, entityId?: string | null, metadata?: Record<string, unknown>) {
    const ip = typeof metadata?.ip === 'string' ? metadata.ip : undefined;
    this.store.appendAudit({ userId, action, entityType: entityId ? 'user' : null, entityId: entityId || null, metadata, ip });
  }

  // Unknown usernames still pay for one bcrypt comparison, so response time does not reveal which accounts exist.
  private dummyPasswordHash() {
    this.dummyHash ||= bcrypt.hash(crypto.randomBytes(18).toString('base64url'), 12);
    return this.dummyHash;
  }

  isSetupComplete() { return Boolean(this.store.db.prepare('SELECT id FROM users LIMIT 1').get()); }

  private claimInitialSetup() {
    const staleBefore = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    this.store.db.prepare('DELETE FROM setup_claims WHERE id = 1 AND claimed_at <= ? AND NOT EXISTS (SELECT 1 FROM users)').run(staleBefore);
    const result = this.store.db.prepare('INSERT OR IGNORE INTO setup_claims (id, claimed_at) VALUES (1, ?)').run(this.store.now());
    if (Number((result as any).changes || 0) !== 1) {
      throw new BadRequestException(this.isSetupComplete() ? 'Setup has already been completed' : 'Initial setup is already in progress');
    }
  }

  private releaseInitialSetup() {
    this.store.db.prepare('DELETE FROM setup_claims WHERE id = 1').run();
  }

  async setup(username: string, password: string) {
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new BadRequestException('Username must be 3-40 characters');
    if (password.length < 12) throw new BadRequestException('Use a password of at least 12 characters');
    this.claimInitialSetup();
    try {
      if (this.isSetupComplete()) throw new BadRequestException('Setup has already been completed');
      const id = crypto.randomUUID();
      const hash = await bcrypt.hash(password, 12);
      this.store.db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(id, username, hash, 'admin', this.store.now());
      this.audit(id, 'auth.setup', id, { username, role: 'admin' });
      return this.createSession(id);
    } finally {
      this.releaseInitialSetup();
    }
  }

  async login(username: string, password: string, context: LoginContext = {}): Promise<LoginSession | MfaChallenge> {
    const attempted = String(username || '').slice(0, 128);
    const ip = context.ip ? String(context.ip).slice(0, 64) : null;
    const user = this.store.db.prepare('SELECT id, password_hash, failed_login_count, last_failed_login_at, locked_until, mfa_enabled_at FROM users WHERE username = ?').get(attempted) as { id: string; password_hash: string; failed_login_count: number | null; last_failed_login_at: string | null; locked_until: string | null; mfa_enabled_at: string | null } | undefined;
    const matches = await bcrypt.compare(String(password || ''), user?.password_hash || await this.dummyPasswordHash());
    if (!user) {
      this.audit(null, 'auth.login_failed', null, { username: attempted, ip, reason: 'unknown_user' });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    const now = Date.now();
    if (user.locked_until && Date.parse(user.locked_until) > now) {
      // Attempts during a lock are refused, even with the right password, and do not extend the lock.
      this.audit(user.id, 'auth.login_failed', user.id, { username: attempted, ip, reason: 'locked', lockedUntil: user.locked_until });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (!matches) {
      this.recordFailedLogin(user, attempted, ip, now);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (user.mfa_enabled_at) {
      // The failure counter is not reset here, so wrong codes keep counting towards the same lockout.
      this.audit(user.id, 'auth.mfa_challenge', user.id, { ip });
      return this.createPendingMfaLogin(user.id, attempted, now);
    }
    return this.finishLogin(user.id, { ip });
  }

  private finishLogin(userId: string, metadata: Record<string, unknown>): LoginSession {
    this.store.db.prepare('UPDATE users SET last_login_at = ?, failed_login_count = 0, last_failed_login_at = NULL, locked_until = NULL WHERE id = ?').run(this.store.now(), userId);
    const session = this.createSession(userId);
    this.audit(userId, 'auth.login', userId, metadata);
    return session;
  }

  private createPendingMfaLogin(userId: string, username: string, now: number): MfaChallenge {
    for (const [key, pending] of this.pendingMfaLogins) if (pending.expiresAt <= now) this.pendingMfaLogins.delete(key);
    // Bound memory: drop the oldest pending logins first.
    while (this.pendingMfaLogins.size >= 1000) this.pendingMfaLogins.delete(this.pendingMfaLogins.keys().next().value as string);
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + AuthService.MFA_PENDING_TTL_MS;
    this.pendingMfaLogins.set(hashSessionToken(token), { userId, username, expiresAt, attempts: 0 });
    return { mfaRequired: true, mfaToken: token, expiresAt: new Date(expiresAt).toISOString() };
  }

  // Second login step: a TOTP code or an unused recovery code. Wrong codes count towards the account lockout.
  async completeMfaLogin(mfaToken: string, code: string, context: LoginContext = {}): Promise<LoginSession> {
    const ip = context.ip ? String(context.ip).slice(0, 64) : null;
    const key = hashSessionToken(String(mfaToken || ''));
    const pending = this.pendingMfaLogins.get(key);
    const now = Date.now();
    const expired = 'Sign-in expired. Enter your password again.';
    if (!pending || pending.expiresAt <= now) {
      this.pendingMfaLogins.delete(key);
      throw new UnauthorizedException(expired);
    }
    const user = this.store.db.prepare('SELECT id, failed_login_count, last_failed_login_at, locked_until, mfa_secret_enc, mfa_enabled_at, mfa_last_step FROM users WHERE id = ?').get(pending.userId) as { id: string; failed_login_count: number | null; last_failed_login_at: string | null; locked_until: string | null; mfa_secret_enc: string | null; mfa_enabled_at: string | null; mfa_last_step: number | null } | undefined;
    if (!user || !user.mfa_enabled_at || !user.mfa_secret_enc) {
      this.pendingMfaLogins.delete(key);
      throw new UnauthorizedException(expired);
    }
    if (user.locked_until && Date.parse(user.locked_until) > now) {
      this.pendingMfaLogins.delete(key);
      this.audit(user.id, 'auth.login_failed', user.id, { username: pending.username, ip, reason: 'locked', lockedUntil: user.locked_until });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    const result = this.checkMfaCode(user, code, now);
    if (!result) {
      pending.attempts += 1;
      if (pending.attempts >= AuthService.MFA_PENDING_MAX_ATTEMPTS) this.pendingMfaLogins.delete(key);
      this.recordFailedLogin(user, pending.username, ip, now, 'bad_mfa_code');
      throw new UnauthorizedException('Invalid authentication code.');
    }
    this.pendingMfaLogins.delete(key);
    if (result.method === 'recovery_code') this.audit(user.id, 'auth.mfa_recovery_code_used', user.id, { ip, remaining: result.remaining });
    return this.finishLogin(user.id, { ip, mfa: result.method });
  }

  // Accepts a 6-digit TOTP code (not a replay of the last accepted step) or an unused recovery code, and consumes it.
  private checkMfaCode(user: { id: string; mfa_secret_enc: string | null; mfa_last_step: number | null }, code: string, now: number): { method: 'totp' } | { method: 'recovery_code'; remaining: number } | null {
    const candidate = String(code || '').replace(/\s/g, '');
    if (/^\d{6}$/.test(candidate)) {
      if (!user.mfa_secret_enc) return null;
      const step = verifyTotp(this.store.decrypt<string>(user.mfa_secret_enc), candidate, now, user.mfa_last_step ?? null);
      if (step === null) return null;
      // Conditional update, so two concurrent requests cannot both use the same step.
      const updated = this.store.db.prepare('UPDATE users SET mfa_last_step = ? WHERE id = ? AND (mfa_last_step IS NULL OR mfa_last_step < ?)').run(step, user.id, step);
      return Number((updated as any).changes || 0) === 1 ? { method: 'totp' } : null;
    }
    const normalized = AuthService.normalizeRecoveryCode(candidate);
    if (normalized.length !== 10) return null;
    const unused = this.store.db.prepare('SELECT id, code_hash FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL').all(user.id) as Array<{ id: string; code_hash: string }>;
    for (const row of unused) {
      if (!AuthService.verifyRecoveryCode(normalized, row.code_hash)) continue;
      const updated = this.store.db.prepare('UPDATE mfa_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(this.store.now(), row.id);
      if (Number((updated as any).changes || 0) !== 1) return null;
      return { method: 'recovery_code', remaining: this.recoveryCodesRemaining(user.id) };
    }
    return null;
  }

  private static normalizeRecoveryCode(value: string) { return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

  // Recovery codes carry 50 random bits; scrypt with a per-code salt keeps a copy of the database from revealing them cheaply.
  private static hashRecoveryCode(normalized: string) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(normalized, salt, 32, { N: 16384, r: 8, p: 1 });
    return `scrypt$16384$8$1$${salt.toString('base64url')}$${hash.toString('base64url')}`;
  }

  private static verifyRecoveryCode(normalized: string, stored: string) {
    const [scheme, n, r, p, saltText, hashText] = String(stored || '').split('$');
    if (scheme !== 'scrypt' || !saltText || !hashText) return false;
    const expected = Buffer.from(hashText, 'base64url');
    const actual = crypto.scryptSync(normalized, Buffer.from(saltText, 'base64url'), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  private static generateRecoveryCode() {
    const characters = [...crypto.randomBytes(10)].map(byte => RECOVERY_ALPHABET[byte & 31]).join('');
    return `${characters.slice(0, 5)}-${characters.slice(5)}`;
  }

  private recoveryCodesRemaining(userId: string) {
    return Number((this.store.db.prepare('SELECT COUNT(*) as count FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId) as any)?.count || 0);
  }

  mfaStatus(userId: string) {
    const row = this.store.db.prepare('SELECT role, mfa_enabled_at, mfa_pending_secret_enc FROM users WHERE id = ?').get(userId) as { role: string; mfa_enabled_at: string | null; mfa_pending_secret_enc: string | null } | undefined;
    if (!row) throw new NotFoundException('User account not found');
    const requiredForAdmins = mfaRequiredForAdmins();
    const required = row.role === 'admin' && requiredForAdmins;
    return { enabled: Boolean(row.mfa_enabled_at), enabledAt: row.mfa_enabled_at, pending: Boolean(row.mfa_pending_secret_enc), recoveryCodesRemaining: this.recoveryCodesRemaining(userId), requiredForAdmins, required, enrolmentRequired: required && !row.mfa_enabled_at };
  }

  // Enrolment step 1: needs the current password; returns the new secret once so the user can add it to an authenticator app.
  async startMfaEnrolment(userId: string, password: string) {
    const user = this.store.db.prepare('SELECT id, username, mfa_enabled_at FROM users WHERE id = ?').get(userId) as { id: string; username: string; mfa_enabled_at: string | null } | undefined;
    if (!user) throw new NotFoundException('User account not found');
    if (user.mfa_enabled_at) throw new BadRequestException('Two-factor authentication is already enabled. Turn it off first to enrol a new device.');
    if (!await this.verifyUserPassword(userId, password)) {
      this.audit(userId, 'auth.mfa_enrolment_failed', userId, { reason: 'bad_password' });
      throw new BadRequestException('The current password is not correct.');
    }
    const secret = generateTotpSecret();
    this.store.db.prepare('UPDATE users SET mfa_pending_secret_enc = ?, mfa_pending_created_at = ? WHERE id = ?').run(this.store.encrypt(secret), this.store.now(), userId);
    this.audit(userId, 'auth.mfa_enrolment_started', userId);
    return { secret, otpauthUri: otpauthUri(MFA_ISSUER, user.username, secret), issuer: MFA_ISSUER, account: user.username };
  }

  // Enrolment step 2: a code from the new secret turns MFA on and returns ten recovery codes, shown only this once.
  confirmMfaEnrolment(userId: string, code: string) {
    const user = this.store.db.prepare('SELECT id, mfa_enabled_at, mfa_pending_secret_enc FROM users WHERE id = ?').get(userId) as { id: string; mfa_enabled_at: string | null; mfa_pending_secret_enc: string | null } | undefined;
    if (!user) throw new NotFoundException('User account not found');
    if (user.mfa_enabled_at) throw new BadRequestException('Two-factor authentication is already enabled.');
    if (!user.mfa_pending_secret_enc) throw new BadRequestException('Start enrolment first.');
    const step = verifyTotp(this.store.decrypt<string>(user.mfa_pending_secret_enc), code, Date.now());
    if (step === null) {
      this.audit(userId, 'auth.mfa_enrolment_failed', userId, { reason: 'bad_code' });
      throw new BadRequestException('That code does not match. Check the time on your device and enter the current code.');
    }
    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => AuthService.generateRecoveryCode());
    const hashes = recoveryCodes.map(recoveryCode => AuthService.hashRecoveryCode(AuthService.normalizeRecoveryCode(recoveryCode)));
    const now = this.store.now();
    this.store.db.transaction(() => {
      this.store.db.prepare('UPDATE users SET mfa_secret_enc = ?, mfa_enabled_at = ?, mfa_last_step = ?, mfa_pending_secret_enc = NULL, mfa_pending_created_at = NULL WHERE id = ?').run(user.mfa_pending_secret_enc, now, step, userId);
      this.store.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
      const insert = this.store.db.prepare('INSERT INTO mfa_recovery_codes (id, user_id, code_hash, used_at, created_at) VALUES (?, ?, ?, NULL, ?)');
      for (const hash of hashes) insert.run(crypto.randomUUID(), userId, hash, now);
    });
    this.audit(userId, 'auth.mfa_enabled', userId, { recoveryCodes: RECOVERY_CODE_COUNT });
    return { ok: true, recoveryCodes };
  }

  // Users turn their own MFA off with their password and a current code (or a recovery code).
  async disableMfa(userId: string, password: string, code: string) {
    const user = this.store.db.prepare('SELECT id, locked_until, mfa_secret_enc, mfa_enabled_at, mfa_last_step FROM users WHERE id = ?').get(userId) as { id: string; locked_until: string | null; mfa_secret_enc: string | null; mfa_enabled_at: string | null; mfa_last_step: number | null } | undefined;
    if (!user) throw new NotFoundException('User account not found');
    if (!user.mfa_enabled_at) throw new BadRequestException('Two-factor authentication is not enabled.');
    if (user.locked_until && Date.parse(user.locked_until) > Date.now()) throw new BadRequestException('The account is temporarily locked after repeated failures. Try again later.');
    const passwordOk = await this.verifyUserPassword(userId, password);
    const codeResult = passwordOk ? this.checkMfaCode(user, code, Date.now()) : null;
    if (!passwordOk || !codeResult) {
      this.audit(userId, 'auth.mfa_disable_failed', userId, { reason: passwordOk ? 'bad_code' : 'bad_password' });
      throw new BadRequestException('The password or the authentication code is not correct.');
    }
    this.clearMfa(userId);
    this.audit(userId, 'auth.mfa_disabled', userId, { method: codeResult.method });
    return { ok: true };
  }

  // The primary administrator can clear another user's MFA (for a lost device). That user's sessions end.
  resetUserMfa(targetUserId: string, actorUserId: string) {
    if (actorUserId !== this.primaryUserId()) throw new ForbiddenException('Only the first administrator can reset two-factor authentication');
    if (targetUserId === actorUserId) throw new BadRequestException('Use Settings, Security to turn off your own two-factor authentication');
    const target = this.store.db.prepare('SELECT id, username, mfa_enabled_at FROM users WHERE id = ?').get(targetUserId) as { id: string; username: string; mfa_enabled_at: string | null } | undefined;
    if (!target) throw new NotFoundException('User account not found');
    let sessionsClosed = 0;
    this.store.db.transaction(() => {
      this.clearMfa(target.id);
      sessionsClosed = Number((this.store.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id) as any).changes || 0);
    });
    for (const [key, pending] of this.pendingMfaLogins) if (pending.userId === target.id) this.pendingMfaLogins.delete(key);
    this.audit(actorUserId, 'auth.mfa_reset', target.id, { username: target.username, wasEnabled: Boolean(target.mfa_enabled_at), sessionsClosed });
    return { ok: true, username: target.username, sessionsClosed };
  }

  private clearMfa(userId: string) {
    this.store.db.prepare('UPDATE users SET mfa_secret_enc = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL, mfa_pending_secret_enc = NULL, mfa_pending_created_at = NULL WHERE id = ?').run(userId);
    this.store.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
  }

  private recordFailedLogin(user: { id: string; failed_login_count: number | null; last_failed_login_at: string | null }, attempted: string, ip: string | null, now: number, reason = 'bad_password') {
    const lastFailure = user.last_failed_login_at ? Date.parse(user.last_failed_login_at) : NaN;
    const previous = Number.isFinite(lastFailure) && now - lastFailure < AuthService.LOCKOUT_RESET_MS ? Number(user.failed_login_count || 0) : 0;
    const failures = previous + 1;
    const failedAt = new Date(now).toISOString();
    let lockedUntil: string | null = null;
    if (failures >= AuthService.LOCKOUT_THRESHOLD) {
      const duration = Math.min(AuthService.LOCKOUT_MAX_MS, AuthService.LOCKOUT_BASE_MS * 2 ** Math.min(20, failures - AuthService.LOCKOUT_THRESHOLD));
      lockedUntil = new Date(now + duration).toISOString();
    }
    this.store.db.prepare('UPDATE users SET failed_login_count = ?, last_failed_login_at = ?, locked_until = ? WHERE id = ?').run(failures, failedAt, lockedUntil, user.id);
    this.audit(user.id, 'auth.login_failed', user.id, { username: attempted, ip, reason, failures });
    if (lockedUntil) this.audit(user.id, 'auth.account_locked', user.id, { username: attempted, ip, failures, lockedUntil });
  }

  unlockUser(targetUserId: string, actorUserId: string) {
    const target = this.store.db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetUserId) as { id: string; username: string } | undefined;
    if (!target) throw new NotFoundException('User account not found');
    this.store.db.prepare('UPDATE users SET failed_login_count = 0, last_failed_login_at = NULL, locked_until = NULL WHERE id = ?').run(target.id);
    this.audit(actorUserId, 'auth.account_unlocked', target.id, { username: target.username });
    return { ok: true, username: target.username };
  }

  private maxLoginSessionsPerUser() {
    return maxLoginSessionsPerUser();
  }

  private enforceLoginSessionLimit(userId: string) {
    const maximum = this.maxLoginSessionsPerUser();
    if (maximum === 0) return;
    const now = this.store.now();
    this.store.db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?').run(userId, now);
    const activeSessions = this.store.db.prepare('SELECT id FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC, id DESC').all(userId, now) as Array<{ id: string }>;
    const sessionsToRemove = activeSessions.slice(Math.max(0, maximum - 1));
    const removeSession = this.store.db.prepare('DELETE FROM sessions WHERE id = ?');
    for (const session of sessionsToRemove) removeSession.run(session.id);
  }

  private createSession(userId: string) {
    this.enforceLoginSessionLimit(userId);
    // The cookie carries the token; the database keeps only its SHA-256.
    const id = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12).toISOString();
    this.store.db.prepare('INSERT INTO sessions (id, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(hashSessionToken(id), userId, csrfToken, expiresAt, this.store.now());
    return { id, csrfToken, expiresAt };
  }

  // An `Authorization: Bearer` header selects API-token authentication; the session cookie is then ignored.
  static bearerToken(request: FastifyRequest): string | null {
    const header = (request as any)?.headers?.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    return match ? match[1] : null;
  }

  getSession(request: FastifyRequest): AuthSession | null {
    const bearer = AuthService.bearerToken(request);
    if (bearer !== null) return this.getApiTokenSession(bearer, request);
    const token = request.cookies?.vb_session;
    if (!token) return null;
    const session = this.store.db.prepare(`SELECT s.*, u.username, u.role, u.mfa_enabled_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?`).get(hashSessionToken(token), this.store.now()) as Omit<AuthSession, 'auth_type'> | undefined;
    return session ? { ...session, auth_type: 'session' } : null;
  }

  private getApiTokenSession(token: string, request: FastifyRequest): AuthSession | null {
    if (!token.startsWith(API_TOKEN_PREFIX) || token.length > 128) return null;
    const row = this.store.db.prepare('SELECT t.id, t.user_id, t.name, t.scope, t.expires_at, t.revoked_at, u.username, u.role, u.mfa_enabled_at FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?').get(hashSessionToken(token)) as { id: string; user_id: string; name: string; scope: ApiTokenScope; expires_at: string; revoked_at: string | null; username: string; role: string; mfa_enabled_at: string | null } | undefined;
    if (!row) return null;
    const now = Date.now();
    const ip = (request as any)?.ip ? String((request as any).ip).slice(0, 64) : null;
    if (row.revoked_at || !(Date.parse(row.expires_at) > now)) {
      this.recordRejectedApiToken(row, row.revoked_at ? 'revoked' : 'expired', ip, now);
      return null;
    }
    const scopeRole = API_TOKEN_SCOPE_ROLE[row.scope];
    const ownerRank = ROLE_RANK[row.role] || 0;
    if (!scopeRole || !ownerRank) return null;
    // The effective role is the lower of the scope and the owner's current role, so a downgrade applies at once.
    const role = ROLE_RANK[scopeRole] <= ownerRank ? scopeRole : row.role;
    this.recordApiTokenUse(row, ip, request, now);
    // A random CSRF value nobody knows, so any CSRF comparison made against a token session fails closed.
    return { id: `api-token:${row.id}`, user_id: row.user_id, csrf_token: crypto.randomBytes(24).toString('base64url'), username: row.username, role, mfa_enabled_at: row.mfa_enabled_at, expires_at: row.expires_at, auth_type: 'api_token', token_id: row.id, token_scope: row.scope, owner_role: row.role };
  }

  private recordApiTokenUse(row: { id: string; user_id: string; name: string; username: string }, ip: string | null, request: FastifyRequest, now: number) {
    const threshold = new Date(now - AuthService.API_TOKEN_USE_INTERVAL_MS).toISOString();
    const updated = this.store.db.prepare('UPDATE api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)').run(new Date(now).toISOString(), ip, row.id, threshold);
    if (Number((updated as any).changes || 0) !== 1) return;
    const route = String((request as any)?.url || '').split('?')[0].slice(0, 200);
    this.store.appendAudit({ userId: row.user_id, actorName: row.username, action: 'auth.token_used', entityType: 'api_token', entityId: row.id, metadata: { name: row.name, ip, method: String((request as any)?.method || ''), route }, ip });
  }

  private recordRejectedApiToken(row: { id: string; user_id: string; name: string; username: string }, reason: 'revoked' | 'expired', ip: string | null, now: number) {
    const last = this.apiTokenRejections.get(row.id);
    if (last !== undefined && now - last < AuthService.API_TOKEN_USE_INTERVAL_MS) return;
    if (this.apiTokenRejections.size >= 1000) this.apiTokenRejections.delete(this.apiTokenRejections.keys().next().value as string);
    this.apiTokenRejections.set(row.id, now);
    this.store.appendAudit({ userId: row.user_id, actorName: row.username, action: 'auth.token_rejected', entityType: 'api_token', entityId: row.id, metadata: { name: row.name, reason, ip }, ip, outcome: 'failure' });
  }

  requireSession(request: FastifyRequest, write = false, options: RequireSessionOptions = {}): AuthSession {
    const session = this.getSession(request);
    if (!session) throw new UnauthorizedException(AuthService.bearerToken(request) !== null ? INVALID_API_TOKEN : 'Login required');
    if (session.auth_type === 'api_token') {
      if (options.browserOnly) throw new ForbiddenException(BROWSER_SESSION_REQUIRED);
      if (write && session.token_scope === 'read') throw new ForbiddenException('This API token is read-only');
      return session;
    }
    if (write && request.headers['x-csrf-token'] !== session.csrf_token) throw new UnauthorizedException('CSRF validation failed');
    return session;
  }

  requireAdmin(request: FastifyRequest, write = request.method !== 'GET', options: RequireSessionOptions = {}) {
    const session = this.requireSession(request, write, options);
    if (session.role !== 'admin') throw new ForbiddenException('Administrator permission required');
    this.assertAdminMfa(session);
    return session;
  }

  requireOperator(request: FastifyRequest, write = request.method !== 'GET', options: RequireSessionOptions = {}) {
    const session = this.requireSession(request, write, options);
    if (session.role !== 'admin' && session.role !== 'operator') throw new ForbiddenException('Operator or administrator permission required');
    this.assertAdminMfa(session);
    return session;
  }

  // With MFA_REQUIRED_FOR_ADMINS on, an administrator without MFA can sign in and enrol but cannot use administrator or operator actions.
  // An administrator's operate-scope token runs as an operator, so the check uses the owner's role: otherwise such a token would bypass the requirement.
  private assertAdminMfa(session: { role: string; owner_role?: string; mfa_enabled_at?: string | null }) {
    if ((session.owner_role ?? session.role) === 'admin' && !session.mfa_enabled_at && mfaRequiredForAdmins()) throw new ForbiddenException(MFA_REQUIRED_MESSAGE);
  }

  private primaryUserId() {
    const user = this.store.db.prepare('SELECT id FROM users ORDER BY created_at ASC, rowid ASC LIMIT 1').get() as { id?: string } | undefined;
    return user?.id || null;
  }

  isPrimaryUser(id: string) { return id === this.primaryUserId(); }

  // Re-authentication for destructive actions: checks the password without creating a session.
  async verifyUserPassword(id: string, password: string) {
    const user = this.store.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(id) as { password_hash: string } | undefined;
    if (!user || typeof password !== 'string' || !password) return false;
    return bcrypt.compare(password, user.password_hash);
  }

  private withUserProtection(items: any[]) {
    const primaryId = this.primaryUserId();
    return items.map(({ mfaEnabledAt, ...user }) => ({ ...user, isPrimary: user.id === primaryId, mfaEnabled: Boolean(mfaEnabledAt) }));
  }

  listUsers() { return this.withUserProtection(this.store.db.prepare('SELECT id,username,role,created_at as createdAt,last_login_at as lastLoginAt,locked_until as lockedUntil,mfa_enabled_at as mfaEnabledAt FROM users ORDER BY username').all() as any[]); }
  listUsersPage(input: any = {}) { const page = Math.max(1, Number.parseInt(String(input.page || '1'), 10) || 1); const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(input.pageSize || '25'), 10) || 25)); const offset = (page - 1) * pageSize; const search = String(input.search || '').trim().toLowerCase(); const where = search ? `WHERE LOWER(COALESCE(username,'') || ' ' || COALESCE(role,'')) LIKE ?` : ''; const params = search ? [`%${search}%`] : []; const total = Number((this.store.db.prepare(`SELECT COUNT(*) as count FROM users ${where}`).get(...params) as any)?.count || 0); const items = this.store.db.prepare(`SELECT id,username,role,created_at as createdAt,last_login_at as lastLoginAt,locked_until as lockedUntil,mfa_enabled_at as mfaEnabledAt FROM users ${where} ORDER BY username LIMIT ? OFFSET ?`).all(...params, pageSize, offset) as any[]; return { items: this.withUserProtection(items), total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) }; }

  async createUser(username: string, password: string, role: string, actorUserId: string | null = null) {
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new BadRequestException('Username must be 3-40 characters');
    if (password.length < 12) throw new BadRequestException('Use a password of at least 12 characters');
    if (!['admin', 'operator', 'viewer'].includes(role)) throw new BadRequestException('Unsupported user role');
    const hash = await bcrypt.hash(password, 12);
    const id = crypto.randomUUID();
    this.store.db.prepare('INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run(id, username, hash, role, this.store.now());
    this.audit(actorUserId, 'user.create', id, { username, role });
    return this.listUsers().find((user: any) => user.username === username);
  }

  // Omitted fields keep their current values; an empty password also means "keep the current password".
  async updateUser(id: string, usernameInput?: string, password?: string, roleInput?: string, actorUserId: string | null = null) {
    const target = this.store.db.prepare('SELECT id,username,password_hash as passwordHash,role FROM users WHERE id = ?').get(id) as { id: string; username: string; passwordHash: string; role: string } | undefined;
    if (!target) throw new NotFoundException('User account not found');
    const username = usernameInput ?? target.username;
    const role = roleInput ?? target.role;
    if (id === this.primaryUserId()) throw new ForbiddenException('The first administrator is protected and cannot be modified');
    if (target.role === 'admin') throw new ForbiddenException('Administrators cannot modify another administrator account');
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new BadRequestException('Username must be 3-40 characters');
    if (!['admin', 'operator', 'viewer'].includes(role)) throw new BadRequestException('Unsupported user role');
    if (password && password.length < 12) throw new BadRequestException('Use a password of at least 12 characters');
    const hash = password ? await bcrypt.hash(password, 12) : target.passwordHash;
    let tokensRevoked = 0;
    try {
      this.store.db.transaction(() => {
        this.store.db.prepare('UPDATE users SET username = ?, password_hash = ?, role = ? WHERE id = ?').run(username, hash, role, id);
        // A new password must lock out anyone still holding a session from the old one.
        if (password) this.store.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
        // API tokens someone could have created with the old password are revoked too.
        if (password) tokensRevoked = Number((this.store.db.prepare("UPDATE api_tokens SET revoked_at = ?, revoked_by = ?, revoked_reason = 'password_changed' WHERE user_id = ? AND revoked_at IS NULL").run(this.store.now(), actorUserId, id) as any).changes || 0);
      });
    } catch (error: any) {
      if (String(error?.message || '').toLowerCase().includes('unique')) throw new BadRequestException('That username is already in use');
      throw error;
    }
    this.audit(actorUserId, 'user.update', id, { username, ...(username !== target.username ? { previousUsername: target.username } : {}), role, ...(role !== target.role ? { previousRole: target.role } : {}), passwordChanged: Boolean(password), sessionsEnded: Boolean(password), ...(password ? { apiTokensRevoked: tokensRevoked } : {}) });
    return this.listUsers().find((user: any) => user.id === id);
  }

  deleteUser(id: string, currentUserId: string) {
    if (id === this.primaryUserId()) throw new ForbiddenException('The first administrator is protected and cannot be deleted');
    if (id === currentUserId) throw new BadRequestException('You cannot delete your own account');
    const target = this.store.db.prepare('SELECT username, role FROM users WHERE id=?').get(id) as { username?: string; role?: string } | undefined;
    if (!target) throw new NotFoundException('User account not found');
    if (target.role === 'admin') throw new ForbiddenException('Administrators cannot delete another administrator account');
    this.store.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id=?').run(id); this.store.db.prepare('DELETE FROM api_tokens WHERE user_id=?').run(id); this.store.db.prepare('DELETE FROM users WHERE id=?').run(id);
    this.audit(currentUserId, 'user.delete', id, { username: target.username, role: target.role });
    return { ok: true };
  }

  // Scopes a user may give a token: never above the user's own role.
  static apiTokenScopesForRole(role: string): ApiTokenScope[] {
    const rank = ROLE_RANK[role] || 0;
    return API_TOKEN_SCOPES.filter(scope => ROLE_RANK[API_TOKEN_SCOPE_ROLE[scope]] <= rank);
  }

  // Creates a token for the user. Needs the current password; the token value is returned only this once.
  async createApiToken(userId: string, input: CreateApiTokenInput) {
    const user = this.store.db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(userId) as { id: string; username: string; role: string } | undefined;
    if (!user) throw new NotFoundException('User account not found');
    const name = String(input?.name ?? '').trim();
    if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new BadRequestException('Name the token with 1-60 characters');
    const scope = String(input?.scope ?? '') as ApiTokenScope;
    if (!API_TOKEN_SCOPES.includes(scope)) throw new BadRequestException('Scope must be read, operate or admin');
    const maxDays = apiTokenMaxLifetimeDays();
    const days = Number(input?.expiresInDays);
    if (!Number.isInteger(days) || days < 1 || days > maxDays) throw new BadRequestException(`Choose an expiry between 1 and ${maxDays} days`);
    if (!AuthService.apiTokenScopesForRole(user.role).includes(scope)) throw new ForbiddenException('A token cannot have more access than your own role');
    const nowIso = this.store.now();
    const active = Number((this.store.db.prepare('SELECT COUNT(*) as count FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?').get(userId, nowIso) as any)?.count || 0);
    if (active >= MAX_ACTIVE_API_TOKENS_PER_USER) throw new BadRequestException(`You already have ${MAX_ACTIVE_API_TOKENS_PER_USER} active tokens. Revoke one first.`);
    if (!await this.verifyUserPassword(userId, String(input?.password ?? ''))) {
      this.store.appendAudit({ userId, actorName: user.username, action: 'auth.token_create_failed', entityType: 'user', entityId: userId, metadata: { reason: 'bad_password', name, scope }, outcome: 'failure' });
      throw new BadRequestException('The current password is not correct.');
    }
    const token = `${API_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const id = crypto.randomUUID();
    const tokenPrefix = token.slice(0, 12);
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    this.store.db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, userId, name, hashSessionToken(token), tokenPrefix, scope, nowIso, expiresAt);
    this.store.appendAudit({ userId, actorName: user.username, action: 'auth.token_created', entityType: 'api_token', entityId: id, metadata: { name, scope, tokenPrefix, expiresAt } });
    return { id, name, scope, token, tokenPrefix, createdAt: nowIso, expiresAt };
  }

  // Administrators see every token (with its owner); other users see their own. Token values are never returned.
  listApiTokens(userId: string, role: string) {
    const all = role === 'admin';
    const rows = this.store.db.prepare(`SELECT t.id, t.user_id as userId, u.username, u.role as ownerRole, t.name, t.token_prefix as tokenPrefix, t.scope, t.created_at as createdAt, t.expires_at as expiresAt, t.last_used_at as lastUsedAt, t.last_used_ip as lastUsedIp, t.revoked_at as revokedAt, t.revoked_reason as revokedReason FROM api_tokens t JOIN users u ON u.id = t.user_id ${all ? '' : 'WHERE t.user_id = ?'} ORDER BY t.created_at DESC, t.id DESC LIMIT 500`).all(...(all ? [] : [userId])) as any[];
    const now = Date.now();
    const items = rows.map(row => ({ ...row, isOwn: row.userId === userId, status: row.revokedAt ? 'revoked' : Date.parse(row.expiresAt) > now ? 'active' : 'expired' }));
    return { items, maxLifetimeDays: apiTokenMaxLifetimeDays(), allowedScopes: AuthService.apiTokenScopesForRole(role) };
  }

  // Owners revoke their own tokens; administrators revoke anyone's, except that only the first administrator revokes another administrator's.
  revokeApiToken(tokenId: string, actorUserId: string) {
    const token = this.store.db.prepare('SELECT t.id, t.user_id, t.name, t.revoked_at, u.username, u.role FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ?').get(tokenId) as { id: string; user_id: string; name: string; revoked_at: string | null; username: string; role: string } | undefined;
    if (!token) throw new NotFoundException('API token not found');
    if (token.user_id !== actorUserId) {
      const actor = this.store.db.prepare('SELECT role FROM users WHERE id = ?').get(actorUserId) as { role: string } | undefined;
      if (actor?.role !== 'admin') throw new ForbiddenException('You can revoke only your own API tokens');
      if (token.role === 'admin' && actorUserId !== this.primaryUserId()) throw new ForbiddenException('Only the first administrator can revoke another administrator\'s API token');
    }
    if (token.revoked_at) return { ok: true, id: token.id, alreadyRevoked: true };
    this.store.db.prepare("UPDATE api_tokens SET revoked_at = ?, revoked_by = ?, revoked_reason = 'revoked' WHERE id = ? AND revoked_at IS NULL").run(this.store.now(), actorUserId, token.id);
    this.store.appendAudit({ userId: actorUserId, action: 'auth.token_revoked', entityType: 'api_token', entityId: token.id, metadata: { name: token.name, owner: token.username, ownerId: token.user_id } });
    return { ok: true, id: token.id, alreadyRevoked: false };
  }

  private configuredRateLimit() {
    return rateLimitPerMinute();
  }

  listActiveSessions(request: FastifyRequest) {
    const currentToken = request.cookies?.vb_session ? hashSessionToken(request.cookies.vb_session) : '';
    const query = (request as any).query || {};
    const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(10, Number.parseInt(String(query.pageSize || '25'), 10) || 25));
    this.store.db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR user_id NOT IN (SELECT id FROM users)').run(this.store.now());
    const total = Number((this.store.db.prepare('SELECT COUNT(*) as count FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.expires_at > ?').get(this.store.now()) as any)?.count || 0);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, pageCount);
    const items = this.store.db.prepare(`
      SELECT s.user_id as userId, u.username, u.role,
             s.created_at as createdAt, s.expires_at as expiresAt,
             CASE WHEN s.id = ? THEN 1 ELSE 0 END as isCurrent
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.expires_at > ?
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ? OFFSET ?
    `).all(currentToken, this.store.now(), pageSize, (safePage - 1) * pageSize) as any[];
    return {
      items: items.map(item => ({ ...item, isCurrent: Boolean(item.isCurrent) })),
      total,
      page: safePage,
      pageSize,
      pageCount,
      rateLimit: {
        // `enabled` describes the general API bucket (production only); login, setup and unauthenticated event-stream limits always apply.
        enabled: isProductionEnvironment(),
        authenticationEnabled: true,
        trustProxy: trustProxyDescription(),
        accountLockoutThreshold: AuthService.LOCKOUT_THRESHOLD,
        accountLockoutMaxMinutes: AuthService.LOCKOUT_MAX_MS / 60000,
        environment: environmentName(),
        requestsPerMinute: this.configuredRateLimit(),
        authenticationAttempts: 10,
        authenticationWindowMinutes: 15,
        maxLoginSessionsPerUser: this.maxLoginSessionsPerUser(),
        scope: 'Per client IP address',
        storage: 'Server memory'
      }
    };
  }

  forceLogoutUser(targetUserId: string, actorUserId: string) {
    const target = this.store.db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(targetUserId) as { id: string; username: string; role: string } | undefined;
    if (!target) throw new NotFoundException('User account not found');
    const actorIsPrimary = actorUserId === this.primaryUserId();
    if (!actorIsPrimary && (target.role === 'admin' || target.role === '')) {
      throw new ForbiddenException('Only the first administrator can force logout an administrator');
    }
    const result = this.store.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetUserId);
    return { ok: true, username: target.username, sessionsClosed: Number((result as any).changes || 0) };
  }

  forceLogoutLowerRoles(actorUserId: string) {
    const actorIsPrimary = actorUserId === this.primaryUserId();
    const result = this.store.db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role IN ('operator', 'viewer'))`).run();
    return { ok: true, sessionsClosed: Number((result as any).changes || 0), includesAdministrators: false, actorIsPrimary };
  }

  forceLogoutEveryone(actorUserId: string) {
    if (actorUserId !== this.primaryUserId()) throw new ForbiddenException('Only the first administrator can force logout everyone');
    const result = this.store.db.prepare('DELETE FROM sessions').run();
    return { ok: true, sessionsClosed: Number((result as any).changes || 0), includesAdministrators: true };
  }

  logout(request: FastifyRequest) {
    const token = request.cookies?.vb_session;
    if (!token) return;
    const id = hashSessionToken(token);
    const session = this.store.db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(id) as { user_id: string } | undefined;
    this.store.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    if (session) this.audit(session.user_id, 'auth.logout', session.user_id, { ip: request.ip ? String(request.ip).slice(0, 64) : null });
  }
}
