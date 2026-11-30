import { Controller, Get, Post, Body, Req, Res, ForbiddenException, BadRequestException } from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { AuthService } from '../auth/auth.service';
import { FULL_IMPORT_CONFIRMATION, KEY_ROTATION_CONFIRMATION, SystemService } from './system.service';
import { EnvironmentDto, FullExportDto, FullImportDto, NotificationDto, RotateEncryptionKeyDto } from '../common/request-dtos';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAcceptedExample, ApiCommonErrorResponses, ApiExampleResponse } from '../common/swagger-responses';
import { Audited } from '../common/audited.decorator';
import { NotificationDeliveryError } from './notification-errors';

@Controller('api/settings')
@ApiTags('System settings, updates, and administration')
@ApiCookieAuth('vb_session')
@ApiCommonErrorResponses()
export class SystemController {
  constructor(private readonly system: SystemService, private readonly auth: AuthService) {}
  @Get('notifications')
  @ApiOperation({ summary: 'Read notification settings.' })
  @ApiExampleResponse(200, 'Notification settings without secret values.', { enabled: true, provider: 'discord', webhookConfigured: true, events: { backup_success: true, backup_failed: true, backup_stale: false, storage_failed: true, capacity_warning: true } })
  notifications(@Req() req: FastifyRequest) { this.auth.requireSession(req); return this.system.getNotificationSettings(); }
  @Post('notifications')
  @Audited('settings.notifications.update')
  @ApiOperation({ summary: 'Save notification provider and event settings.' })
  @ApiExampleResponse(201, 'Notification settings saved. Secret values are not returned.', { enabled: true, provider: 'discord', webhookConfigured: true, events: { backup_success: true, backup_failed: true, backup_stale: false, storage_failed: true, capacity_warning: true } })
  async saveNotifications(@Req() req: FastifyRequest, @Body() body: NotificationDto) { const session = this.auth.requireAdmin(req); const result = await this.system.saveNotificationSettings(body); this.system.audit(session.user_id, 'settings.notifications.update', undefined, undefined, { provider: result.provider, enabled: result.enabled }); return result; }
  @Post('notifications/test')
  @Audited('settings.notifications.test')
  @ApiOperation({ summary: 'Send a test notification through the saved provider. Uses the same adapter, SSRF guard and redaction as real alerts, and works while alerts are disabled.' })
  @ApiExampleResponse(201, 'The provider accepted the test notification.', { ok: true, provider: 'slack' })
  async testNotification(@Req() req: FastifyRequest) {
    const session = this.auth.requireAdmin(req);
    try {
      const result = await this.system.sendTestNotification();
      this.system.audit(session.user_id, 'settings.notifications.test', undefined, undefined, { provider: result.provider, delivered: true });
      return result;
    } catch (error) {
      if (!(error instanceof NotificationDeliveryError)) throw error;
      // The audit interceptor records the failure with this fixed, secret-free message.
      throw new BadRequestException(`Test notification failed: ${error.message}`);
    }
  }
  @Get('capacity')
  @ApiOperation({ summary: 'Read application storage capacity information.' })
  @ApiExampleResponse(200, 'Application and local backup capacity.', [{ name: 'Application data', path: './data', totalBytes: 100000000000, freeBytes: 65000000000, usedPercent: 35 }, { name: 'Local backups', path: './data/backups', totalBytes: 100000000000, freeBytes: 65000000000, usedPercent: 35 }])
  capacity(@Req() req: FastifyRequest) { this.auth.requireSession(req); return this.system.capacity(); }
  @Get('environment')
  @ApiOperation({ summary: 'Read the configured runtime environment.' })
  @ApiExampleResponse(200, 'Current and configured runtime environment.', { currentEnvironment: 'production', configuredEnvironment: 'production', pendingRestart: false, productionProtections: true, requiresRestart: true })
  environment(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.system.environmentSettings(); }
  @Post('environment')
  @Audited('settings.environment.update')
  @ApiOperation({ summary: 'Change development or production mode. Primary administrator only.' })
  @ApiExampleResponse(201, 'Environment saved without restarting.', { currentEnvironment: 'development', configuredEnvironment: 'production', pendingRestart: true, productionProtections: true, requiresRestart: true, message: 'Environment saved as production. Restart VaultBack to apply it.' })
  @ApiAcceptedExample('Environment saved and restart requested.', { currentEnvironment: 'development', configuredEnvironment: 'production', pendingRestart: true, productionProtections: true, requiresRestart: true, ok: true, message: 'Environment saved as production. Restart requested.' })
  saveEnvironment(@Req() req: FastifyRequest, @Body() body: EnvironmentDto, @Res() reply: FastifyReply) {
    const session = this.auth.requireAdmin(req, true);
    if (!this.auth.isPrimaryUser(session.user_id)) throw new ForbiddenException('Only the first administrator can change the runtime environment');
    const result = this.system.saveEnvironment(body?.environment);
    this.system.audit(session.user_id, 'settings.environment.update', undefined, undefined, { environment: result.configuredEnvironment });
    if (body?.restart === true) return reply.code(202).send({ ...result, ...this.system.requestRestart(session.user_id), message: `Environment saved as ${result.configuredEnvironment}. Restart requested.` });
    return reply.send(result);
  }
  @Get('setup')
  @ApiOperation({ summary: 'Read first-run setup status.' })
  @ApiExampleResponse(200, 'Setup completion counts.', { connections: 1, storage: 1, schedules: 1, complete: true })
  setup(@Req() req: FastifyRequest) { this.auth.requireSession(req); return this.system.setupStatus(); }
  @Get('rate-limit-usage')
  @ApiOperation({ summary: 'List current API request usage by client IP.' })
  @ApiExampleResponse(200, 'Paginated per-IP API usage for the current minute.', { enabled: true, environment: 'production', windowStartedAt: '2026-08-03T07:30:00.000Z', resetAt: '2026-08-03T07:31:00.000Z', limit: 800, items: [{ ip: '192.0.2.10', requests: 42, remaining: 758, limit: 800, resetAt: '2026-08-03T07:31:00.000Z' }], total: 1, page: 1, pageSize: 25, pageCount: 1 })
  rateLimitUsage(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.system.listApiUsage((req as any).query || {}); }
  @Get('audit')
  @ApiOperation({ summary: 'List administrator audit events.' })
  @ApiExampleResponse(200, 'Paginated administrator audit events.', { items: [{ id: 'audit_01HXYZ123', action: 'settings.notifications.update', entityType: null, entityId: null, metadata: {}, createdAt: '2026-08-03T07:30:00.000Z', username: 'admin' }], total: 1, page: 1, pageSize: 25, pageCount: 1 })
  audit(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.system.listAudit((req as any).query || {}); }
  @Get('audit/verify')
  @ApiOperation({ summary: 'Verify the audit log hash chain and report the first broken link. Administrators only.' })
  @ApiExampleResponse(200, 'Audit chain verification result.', { status: 'intact', checkedAt: '2026-11-26T10:00:00.000Z', totalRows: 120, preChainRows: 40, chainedRows: 80, headSequence: 80, chainStartedAt: '2026-11-26T09:00:00.000Z', firstBroken: null })
  verifyAudit(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.system.verifyAudit(); }
  @Get('audit/export')
  @Audited('audit.export')
  @ApiOperation({ summary: 'Download audit rows with their chain fields as CSV or JSON. Query: format=csv|json, from, to (YYYY-MM-DD or ISO timestamp). Administrators only; audited.' })
  exportAudit(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const session = this.auth.requireAdmin(req);
    const query = ((req as any).query || {}) as { format?: string; from?: string; to?: string };
    const result = this.system.exportAudit(query);
    this.system.audit(session.user_id, 'audit.export', undefined, undefined, { format: result.format, from: result.filters.from, to: result.filters.to, rows: result.rows, integrity: result.integrity.status });
    reply.header('Content-Disposition', `attachment; filename="${result.filename}"`);
    reply.header('Cache-Control', 'no-store');
    reply.type(result.contentType);
    return reply.send(result.body);
  }
  @Get('export')
  @ApiOperation({ summary: 'Export configuration without secret values.' })
  @ApiExampleResponse(200, 'Safe configuration export. Credentials and other secret values are excluded.', { exportedAt: '2026-08-03T07:30:00.000Z', warning: 'Reference only: passwords, tokens, storage settings and encrypted values are excluded, and VaultBack cannot import this file. Use the encrypted full export to move a workspace with its credentials.', connections: [], storage: [], jobs: [] })
  exportConfig(@Req() req: FastifyRequest) { const session = this.auth.requireAdmin(req); this.system.audit(session.user_id, 'config.export'); return this.system.exportSafeConfig(); }
  @Post('export/full')
  @Audited('config.full_export')
  @ApiOperation({ summary: 'Export an encrypted full configuration package.' })
  @ApiExampleResponse(201, 'Encrypted full configuration export package. It contains every saved credential and every encryption key, protected only by the export password (at least 16 characters, scrypt N=2^17).', { format: 'vaultback-encrypted-export', version: 3, kdf: 'scrypt', kdfParams: { N: 131072, r: 8, p: 1 }, salt: 'base64url-salt', iv: 'base64url-iv', tag: 'base64url-auth-tag', ciphertext: 'base64url-ciphertext' })
  async fullExport(@Req() req: FastifyRequest, @Body() body: FullExportDto, @Res() reply: FastifyReply) { const session = this.auth.requireAdmin(req, undefined, { browserOnly: true }); const result = await this.system.fullExport(String(body.password || '')); this.system.audit(session.user_id, 'config.full_export'); reply.header('Content-Disposition', 'attachment; filename="vaultback-encrypted-export.json"'); reply.type('application/json'); return reply.send(JSON.stringify(result)); }
  @Post('import/full')
  @Audited('config.full_import')
  @ApiOperation({ summary: 'Import an encrypted full configuration package. Primary administrator only.' })
  @ApiExampleResponse(201, 'Encrypted configuration staged for activation after restart.', { ok: true, requiresRestart: true, message: 'Encrypted configuration staged. Restart VaultBack to activate the imported configuration.' })
  async fullImport(@Req() req: FastifyRequest, @Body() body: FullImportDto) {
    const session = this.auth.requireAdmin(req, true, { browserOnly: true });
    // The import replaces users, audit history and credentials, so only the first administrator may run it.
    if (!this.auth.isPrimaryUser(session.user_id)) throw new ForbiddenException('Only the first administrator can import a full configuration');
    if (body.confirmation !== FULL_IMPORT_CONFIRMATION) throw new BadRequestException(`Type ${FULL_IMPORT_CONFIRMATION} to confirm replacing the configuration`);
    // 403 rather than 401 so a mistyped password does not end the administrator's session in the browser.
    if (!(await this.auth.verifyUserPassword(session.user_id, String(body.currentPassword || '')))) {
      this.system.audit(session.user_id, 'config.full_import_rejected', undefined, undefined, { reason: 'current_password_invalid' });
      throw new ForbiddenException('Your current password is incorrect');
    }
    const result = await this.system.importFull(body.package, String(body.password || ''), session.user_id, session.username);
    this.system.audit(session.user_id, 'config.full_import');
    return result;
  }
  @Get('encryption')
  @ApiOperation({ summary: 'Read encryption key status: active and retired key IDs and how many stored values use each. Key values are never returned. Administrators only.' })
  @ApiExampleResponse(200, 'Encryption keyring status.', { mode: 'file', activeKid: '3f9c2a7d10b84e65', legacyKid: 'a1b2c3d4e5f60718', keys: [{ kid: '3f9c2a7d10b84e65', status: 'active', source: 'file', createdAt: '2026-11-26T10:00:00.000Z', retiredAt: null, original: false, records: 12 }, { kid: 'a1b2c3d4e5f60718', status: 'retired', source: 'legacy', createdAt: null, retiredAt: '2026-11-26T10:00:00.000Z', original: true, records: 0 }], unknownKeyRecords: 0, legacyFormatRecords: 0, lastRotation: { at: '2026-11-26T10:00:00.000Z', by: 'admin' }, check: { status: 'ok', message: 'Stored encrypted configuration can be decrypted', checkedRecords: 12, checkedAt: '2026-11-26T10:00:00.000Z' } })
  encryptionKeys(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.system.encryptionKeys(); }
  @Post('encryption/rotate')
  @Audited('encryption.key_rotate')
  @ApiOperation({ summary: 'Generate a new encryption key, back up the key files, and re-encrypt every stored credential in one transaction. The old key is kept as retired. Primary administrator only; requires the current password and the phrase ROTATE ENCRYPTION KEY.' })
  @ApiExampleResponse(201, 'Key rotated and stored credentials re-encrypted.', { ok: true, generated: true, mode: 'file', previousActiveKid: 'a1b2c3d4e5f60718', newActiveKid: '3f9c2a7d10b84e65', reencrypted: 12, backupDirectory: 'key-backups/2026-11-26T10-00-00-000Z-1a2b3c', message: 'A new encryption key is active.' })
  async rotateEncryptionKey(@Req() req: FastifyRequest, @Body() body: RotateEncryptionKeyDto) {
    const session = this.auth.requireAdmin(req, true, { browserOnly: true });
    // Rotation touches every stored credential, so only the first administrator may run it.
    if (!this.auth.isPrimaryUser(session.user_id)) throw new ForbiddenException('Only the first administrator can rotate the encryption key');
    if (body?.confirmation !== KEY_ROTATION_CONFIRMATION) throw new BadRequestException(`Type ${KEY_ROTATION_CONFIRMATION} to confirm the key rotation`);
    if (!(await this.auth.verifyUserPassword(session.user_id, String(body.currentPassword || '')))) {
      this.system.audit(session.user_id, 'encryption.key_rotate_rejected', undefined, undefined, { reason: 'current_password_invalid' });
      throw new ForbiddenException('Your current password is incorrect');
    }
    return this.system.rotateEncryptionKey({ userId: session.user_id, username: session.username });
  }
  @Post('restart')
  @Audited('system.restart')
  @ApiOperation({ summary: 'Request a graceful application restart through the supervisor.' })
  @ApiAcceptedExample('Graceful restart requested.', { ok: true, message: 'Restart requested. The service manager should bring VaultBack back online shortly.' })
  restart(@Req() req: FastifyRequest, @Res() reply: FastifyReply) { const session = this.auth.requireAdmin(req, true); return reply.code(202).send(this.system.requestRestart(session.user_id)); }
  @Get('update')
  @ApiOperation({ summary: 'Read current and available software release information.' })
  @ApiExampleResponse(200, 'Current update status and available release notes.', { enabled: true, currentVersion: '0.1.27', channel: 'stable', latestVersion: '0.1.27', updateAvailable: false, releaseNotesUrl: null, publishedAt: null, releases: [], checkedAt: '2026-08-03T07:30:00.000Z', status: 'current', progress: 0, error: '' })
  updateInfo(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.system.updateInfo(); }
  @Post('update/check')
  @Audited('system.update.check')
  @ApiOperation({ summary: 'Check the configured release manifest for updates.' })
  @ApiExampleResponse(201, 'Update manifest checked successfully.', { enabled: true, currentVersion: '0.1.27', channel: 'stable', latestVersion: '0.1.28', updateAvailable: true, releaseNotesUrl: 'https://github.com/dr-rei/VaultBack/releases/tag/v0.1.28', publishedAt: '2026-08-04T07:30:00.000Z', releases: [{ version: '0.1.28', releaseNotesUrl: 'https://github.com/dr-rei/VaultBack/releases/tag/v0.1.28', publishedAt: '2026-08-04T07:30:00.000Z' }], checkedAt: '2026-08-04T07:31:00.000Z', status: 'available', progress: 0, error: '' })
  checkUpdate(@Req() req: FastifyRequest) { this.auth.requireAdmin(req, true); return this.system.checkForUpdate(); }
  @Post('update/install')
  @Audited('system.update.start')
  @ApiOperation({ summary: 'Start a verified software update.' })
  @ApiAcceptedExample('Verified update queued for the configured process supervisor.', { ok: true, state: 'queued', targetVersion: '0.1.28', message: 'Update started. The application will restart through its configured process manager.' })
  installUpdate(@Req() req: FastifyRequest, @Res() reply: FastifyReply) { const session = this.auth.requireAdmin(req, true); return reply.code(202).send(this.system.startUpdate(session.user_id)); }
}
