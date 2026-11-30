import { Body, Controller, Delete, Get, Param, Patch, Post, Req, Res } from '@nestjs/common';
import { Audited } from '../common/audited.decorator';
import { FastifyReply, FastifyRequest } from 'fastify';
import { AuthService } from './auth.service';
import { RealtimeService } from '../system/realtime.service';
import { isProductionEnvironment } from '../common/app-config';
import { ApiTokenCreateDto, CredentialsDto, MfaCodeDto, MfaDisableDto, MfaLoginDto, MfaPasswordDto, UserDto } from '../common/request-dtos';
import { ApiCookieAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiCommonErrorResponses, ApiExampleResponse } from '../common/swagger-responses';

// Account, session, two-factor and token management need a signed-in browser session: an API token cannot
// create users, mint further tokens or change sign-in security, so a leaked token cannot outlive its revocation.
const BROWSER_ONLY = { browserOnly: true };

@Controller('api/auth')
@ApiTags('Authentication and users')
@ApiCommonErrorResponses()
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly realtime: RealtimeService) {}

  @Get('status')
  @ApiOperation({ summary: 'Check whether initial administrator setup is complete.' })
  @ApiResponse({ status: 200, description: 'Setup status.', schema: { example: { setupComplete: true } } })
  status() { return { setupComplete: this.auth.isSetupComplete() }; }

  @Post('setup')
  @Audited('auth.setup')
  @ApiOperation({ summary: 'Create the first administrator and start a session.' })
  @ApiResponse({ status: 201, description: 'Administrator created; the session cookie is set.', schema: { example: { ok: true, csrfToken: 'csrf-token-value' } } })
  async setup(@Body() body: CredentialsDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const session = await this.auth.setup(body.username || '', body.password || '');
    this.setCookie(reply, session.id);
    return { ok: true, csrfToken: session.csrfToken };
  }

  @Post('login')
  @Audited('auth.login')
  @ApiOperation({ summary: 'Authenticate a user and start a session.' })
  @ApiResponse({ status: 201, description: 'Authenticated; the session cookie is set.', schema: { example: { ok: true, csrfToken: 'csrf-token-value' } } })
  @ApiResponse({ status: 201, description: 'Password accepted for an account with two-factor authentication: no session yet. Send the token and a code to /api/auth/login/mfa.', schema: { example: { ok: false, mfaRequired: true, mfaToken: 'pending-login-token', expiresAt: '2026-11-26T10:05:00.000Z' } } })
  @ApiResponse({ status: 401, description: 'Invalid credentials, or the account is temporarily locked after repeated failures (same message for both).' })
  async login(@Req() request: FastifyRequest, @Body() body: CredentialsDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.auth.login(body.username || '', body.password || '', { ip: request.ip });
    if (result.mfaRequired) return { ok: false, mfaRequired: true, mfaToken: result.mfaToken, expiresAt: result.expiresAt };
    this.setCookie(reply, result.id);
    return { ok: true, csrfToken: result.csrfToken };
  }

  @Post('login/mfa')
  @Audited('auth.login')
  @ApiOperation({ summary: 'Second sign-in step for accounts with two-factor authentication: an authenticator code or a recovery code.' })
  @ApiResponse({ status: 201, description: 'Authenticated; the session cookie is set.', schema: { example: { ok: true, csrfToken: 'csrf-token-value' } } })
  @ApiResponse({ status: 401, description: 'Wrong or reused code (counts towards the account lockout), or the pending login expired.' })
  async loginMfa(@Req() request: FastifyRequest, @Body() body: MfaLoginDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const session = await this.auth.completeMfaLogin(body.mfaToken || '', body.code || '', { ip: request.ip });
    this.setCookie(reply, session.id);
    return { ok: true, csrfToken: session.csrfToken };
  }

  @Get('mfa')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Two-factor authentication status of the signed-in user.' })
  @ApiExampleResponse(200, 'Two-factor status. Secrets are never returned here.', { enabled: true, enabledAt: '2026-11-26T10:00:00.000Z', pending: false, recoveryCodesRemaining: 10, requiredForAdmins: false, required: false, enrolmentRequired: false })
  mfaStatus(@Req() request: FastifyRequest) { const session = this.auth.requireSession(request, false, BROWSER_ONLY); return this.auth.mfaStatus(session.user_id); }

  @Post('mfa/enrol')
  @Audited('auth.mfa_enrolment_started')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Start two-factor enrolment for the signed-in user. Needs the current password; returns the new secret once.' })
  @ApiExampleResponse(201, 'Enrolment started. Add the secret to an authenticator app, then confirm with a code.', { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/VaultBack:admin?secret=...', issuer: 'VaultBack', account: 'admin' })
  async startMfaEnrolment(@Req() request: FastifyRequest, @Body() body: MfaPasswordDto) { const session = this.auth.requireSession(request, true, BROWSER_ONLY); return this.auth.startMfaEnrolment(session.user_id, body.password || ''); }

  @Post('mfa/confirm')
  @Audited('auth.mfa_enabled')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Finish two-factor enrolment with a code from the new secret. Returns ten single-use recovery codes, shown only once.' })
  @ApiExampleResponse(201, 'Two-factor authentication enabled.', { ok: true, recoveryCodes: ['abcde-fghij'] })
  confirmMfaEnrolment(@Req() request: FastifyRequest, @Body() body: MfaCodeDto) { const session = this.auth.requireSession(request, true, BROWSER_ONLY); return this.auth.confirmMfaEnrolment(session.user_id, body.code || ''); }

  @Post('mfa/disable')
  @Audited('auth.mfa_disabled')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Turn off two-factor authentication for the signed-in user. Needs the password and a current code or a recovery code.' })
  @ApiExampleResponse(201, 'Two-factor authentication turned off.', { ok: true })
  async disableMfa(@Req() request: FastifyRequest, @Body() body: MfaDisableDto) { const session = this.auth.requireSession(request, true, BROWSER_ONLY); return this.auth.disableMfa(session.user_id, body.password || '', body.code || ''); }

  @Post('logout')
  @Audited('auth.logout')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'End the current user session.' })
  @ApiExampleResponse(200, 'Session ended and the session cookie was cleared.', { ok: true })
  logout(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const session = this.auth.requireSession(request, true, BROWSER_ONLY); this.auth.logout(request); this.realtime.disconnectUser(session.user_id); reply.clearCookie('vb_session', { path: '/' }); return { ok: true };
  }

  @Get('me')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Return the current user and CSRF session information.' })
  @ApiExampleResponse(200, 'Current authenticated user and CSRF token.', { userId: 'user_01HXYZ123', username: 'admin', role: 'admin', isPrimary: true, csrfToken: 'csrf-token-value' })
  me(@Req() request: FastifyRequest) {
    const session = this.auth.requireSession(request, false);
    const mfa = this.auth.mfaStatus(session.user_id);
    const viaToken = session.auth_type === 'api_token';
    // For an API token, `role` is the effective role (the lower of the token scope and the owner's role) and there is no CSRF token.
    return { userId: session.user_id, username: session.username, role: session.role, isPrimary: this.auth.isPrimaryUser(session.user_id), csrfToken: viaToken ? null : session.csrf_token, mfaEnabled: mfa.enabled, mfaRequired: mfa.required, mfaEnrolmentRequired: mfa.enrolmentRequired, authType: session.auth_type, ...(viaToken ? { tokenId: session.token_id, tokenScope: session.token_scope, tokenExpiresAt: session.expires_at } : {}) };
  }

  @Get('tokens')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'List API tokens: your own, or every user\'s for administrators. Token values are never returned.' })
  @ApiExampleResponse(200, 'API tokens.', { items: [{ id: 'token-id', userId: 'user_01HXYZ123', username: 'admin', name: 'nightly-ci', tokenPrefix: 'vbt_AbCd1234', scope: 'operate', createdAt: '2026-11-26T10:00:00.000Z', expiresAt: '2027-02-24T10:00:00.000Z', lastUsedAt: null, lastUsedIp: null, revokedAt: null, revokedReason: null, isOwn: true, status: 'active' }], maxLifetimeDays: 90, allowedScopes: ['read', 'operate', 'admin'] })
  listApiTokens(@Req() request: FastifyRequest) { const session = this.auth.requireSession(request, false, BROWSER_ONLY); return this.auth.listApiTokens(session.user_id, session.role); }

  @Post('tokens')
  @Audited('auth.token_created')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Create an API token for yourself. Needs the current password; the token is returned only in this response.' })
  @ApiExampleResponse(201, 'Token created. Store it now; it cannot be shown again.', { id: 'token-id', name: 'nightly-ci', scope: 'operate', token: 'vbt_...', tokenPrefix: 'vbt_AbCd1234', createdAt: '2026-11-26T10:00:00.000Z', expiresAt: '2027-02-24T10:00:00.000Z' })
  async createApiToken(@Req() request: FastifyRequest, @Body() body: ApiTokenCreateDto) {
    const session = this.auth.requireSession(request, true, BROWSER_ONLY);
    // MFA_REQUIRED_FOR_ADMINS also blocks administrators without MFA from minting administrator tokens.
    if (body.scope === 'admin') this.auth.requireAdmin(request, true, BROWSER_ONLY);
    return this.auth.createApiToken(session.user_id, body);
  }

  @Post('tokens/:id/revoke')
  @Audited('auth.token_revoked', 'api_token')
  @ApiCookieAuth('vb_session')
  @ApiParam({ name: 'id', description: 'API token ID.' })
  @ApiOperation({ summary: 'Revoke an API token. Owners revoke their own; administrators revoke other users\' tokens (another administrator\'s only as the first administrator).' })
  @ApiExampleResponse(201, 'Token revoked.', { ok: true, id: 'token-id', alreadyRevoked: false })
  revokeApiToken(@Req() request: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireSession(request, true, BROWSER_ONLY); return this.auth.revokeApiToken(id, session.user_id); }

  @Get('users')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'List users with pagination and search.' })
  @ApiExampleResponse(200, 'Paginated user accounts.', { items: [{ id: 'user_01HXYZ123', username: 'admin', role: 'admin', createdAt: '2026-08-03T07:00:00.000Z', lastLoginAt: '2026-08-03T07:30:00.000Z', isPrimary: true }], total: 1, page: 1, pageSize: 25, pageCount: 1 })
  users(@Req() request: FastifyRequest) { this.auth.requireAdmin(request, undefined, BROWSER_ONLY); return this.auth.listUsersPage((request as any).query || {}); }
  @Post('users')
  @Audited('user.create')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Create a user account.' })
  @ApiExampleResponse(201, 'User account created.', { id: 'user_01HXYZ456', username: 'operator-one', role: 'operator', createdAt: '2026-08-03T07:00:00.000Z', lastLoginAt: null, isPrimary: false })
  async createUser(@Req() request: FastifyRequest, @Body() body: UserDto) { const session = this.auth.requireAdmin(request, undefined, BROWSER_ONLY); return this.auth.createUser(body.username || '', body.password || '', body.role || 'operator', session.user_id); }
  @Patch('users/:id')
  @Audited('user.update', 'user')
  @ApiCookieAuth('vb_session')
  @ApiParam({ name: 'id', description: 'User ID.' })
  @ApiOperation({ summary: 'Update a user account subject to role permissions.' })
  @ApiExampleResponse(200, 'User account updated.', { id: 'user_01HXYZ456', username: 'operator-one', role: 'viewer', createdAt: '2026-08-03T07:00:00.000Z', lastLoginAt: null, isPrimary: false })
  async updateUser(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: UserDto) {
    const session = this.auth.requireAdmin(request, undefined, BROWSER_ONLY);
    const previousRole = this.auth.listUsers().find((existing: any) => existing.id === id)?.role;
    // Omitted fields keep their current values.
    const user = await this.auth.updateUser(id, body.username, body.password, body.role, session.user_id);
    // The service revoked the user's sessions; close any live stream opened with them.
    if (body.password) { this.realtime.disconnectUser(id); this.realtime.publish('sessions', { reason: 'sessions_changed' }); }
    // Live streams keep the topics chosen for the old role; close them so the client reconnects with the new role's topics.
    else if (user && previousRole !== user.role) this.realtime.disconnectUser(id);
    return user;
  }
  @Post('users/:id/unlock')
  @Audited('auth.account_unlocked', 'user')
  @ApiCookieAuth('vb_session')
  @ApiParam({ name: 'id', description: 'User ID whose login lockout should be cleared.' })
  @ApiOperation({ summary: 'Clear the failed-login lockout of a user account. Administrators only; audited.' })
  @ApiExampleResponse(201, 'Lockout cleared.', { ok: true, username: 'operator-one' })
  unlockUser(@Req() request: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireAdmin(request, true, BROWSER_ONLY); return this.auth.unlockUser(id, session.user_id); }
  @Post('users/:id/mfa/reset')
  @Audited('auth.mfa_reset', 'user')
  @ApiCookieAuth('vb_session')
  @ApiParam({ name: 'id', description: 'User ID whose two-factor authentication should be cleared.' })
  @ApiOperation({ summary: 'Clear another user\'s two-factor authentication and end their sessions. Primary administrator only; audited.' })
  @ApiExampleResponse(201, 'Two-factor authentication cleared.', { ok: true, username: 'admin-two', sessionsClosed: 1 })
  resetUserMfa(@Req() request: FastifyRequest, @Param('id') id: string) {
    const session = this.auth.requireAdmin(request, true, BROWSER_ONLY);
    const result = this.auth.resetUserMfa(id, session.user_id);
    this.realtime.disconnectUser(id); this.realtime.publish('sessions', { reason: 'sessions_changed' });
    return result;
  }
  @Delete('users/:id')
  @Audited('user.delete', 'user')
  @ApiCookieAuth('vb_session')
  @ApiParam({ name: 'id', description: 'User ID.' })
  @ApiOperation({ summary: 'Delete a user account.' })
  @ApiExampleResponse(200, 'User account deleted.', { ok: true })
  deleteUser(@Req() request: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireAdmin(request, undefined, BROWSER_ONLY); return this.auth.deleteUser(id, session.user_id); }
  @Get('sessions')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'List active administrator-visible sessions.' })
  @ApiExampleResponse(200, 'Paginated active sessions and rate-limit configuration.', { items: [{ userId: 'user_01HXYZ123', username: 'admin', role: 'admin', createdAt: '2026-08-03T07:00:00.000Z', expiresAt: '2026-08-03T19:00:00.000Z', isCurrent: true }], total: 1, page: 1, pageSize: 25, pageCount: 1, rateLimit: { enabled: true, environment: 'production', requestsPerMinute: 800, authenticationAttempts: 10, authenticationWindowMinutes: 15, maxLoginSessionsPerUser: 0, scope: 'Per client IP address', storage: 'Server memory' } })
  sessions(@Req() request: FastifyRequest) { this.auth.requireAdmin(request, undefined, BROWSER_ONLY); return this.auth.listActiveSessions(request); }
  @Post('sessions/logout-lower')
  @Audited('sessions.logout_lower_roles')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Force logout of operator and viewer sessions.' })
  @ApiExampleResponse(201, 'Operator and viewer sessions closed.', { ok: true, sessionsClosed: 2, includesAdministrators: false, actorIsPrimary: true })
  logoutLowerSessions(@Req() request: FastifyRequest) { const session = this.auth.requireAdmin(request, undefined, BROWSER_ONLY); const result = this.auth.forceLogoutLowerRoles(session.user_id); this.realtime.publish('sessions', { reason: 'sessions_changed' }); return result; }
  @Post('sessions/logout-all')
  @Audited('sessions.logout_all')
  @ApiCookieAuth('vb_session')
  @ApiOperation({ summary: 'Force logout of every session. Primary administrator only.' })
  @ApiExampleResponse(201, 'All sessions closed.', { ok: true, sessionsClosed: 3, includesAdministrators: true })
  logoutAllSessions(@Req() request: FastifyRequest) { const session = this.auth.requireAdmin(request, undefined, BROWSER_ONLY); const result = this.auth.forceLogoutEveryone(session.user_id); this.realtime.disconnectAll(); return result; }
  @Post('users/:id/logout-sessions')
  @Audited('sessions.logout_user', 'user')
  @ApiCookieAuth('vb_session')
  @ApiParam({ name: 'id', description: 'User ID whose sessions should be revoked.' })
  @ApiOperation({ summary: 'Force logout of one user.' })
  @ApiExampleResponse(201, 'All sessions belonging to the selected user were closed.', { ok: true, username: 'operator-one', sessionsClosed: 1 })
  logoutUserSessions(@Req() request: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireAdmin(request, undefined, BROWSER_ONLY); const result = this.auth.forceLogoutUser(id, session.user_id); this.realtime.disconnectUser(id); this.realtime.publish('sessions', { reason: 'sessions_changed' }); return result; }

  private setCookie(reply: FastifyReply, value: string) {
    reply.setCookie('vb_session', value, { httpOnly: true, sameSite: 'strict', secure: isProductionEnvironment(), path: '/', maxAge: 60 * 60 * 12 });
  }
}
