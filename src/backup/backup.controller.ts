import { Body, Controller, Delete, Get, Param, Post, Req, Res } from '@nestjs/common';
import { Audited } from '../common/audited.decorator';
import { FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import { AuthService } from '../auth/auth.service';
import { BackupService } from './backup.service';
import { ToolInstallerService } from './tool-installer.service';
import { BackupJobDto, DatabaseConnectionDto, DeleteReferenceDto, RestoreDto, RestorePreflightDto } from '../common/request-dtos';
import { ApiCookieAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ApiAcceptedExample, ApiCommonErrorResponses, ApiExampleResponse, ApiFileResponse } from '../common/swagger-responses';
import { SystemService } from '../system/system.service';

@Controller('api')
@ApiTags('Backups, schedules, and database connections')
@ApiCookieAuth('vb_session')
@ApiCommonErrorResponses()
export class BackupController {
  constructor(private readonly backups: BackupService, private readonly auth: AuthService, private readonly tools: ToolInstallerService, private readonly system: SystemService) {}
  private withDisconnect<T>(req: FastifyRequest, operation: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    const socket = req.raw?.socket;
    if (!socket) return operation();
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('Client disconnected while awaiting execution completion'));
    socket.once('close',abort);
    return operation(controller.signal).finally(() => socket.removeListener('close',abort));
  }
  @Get('dependencies/status')
  @ApiOperation({ summary: 'Check bundled database tool health and availability.' })
  @ApiExampleResponse(200, 'Bundled database tool diagnostics.', { ok: true, engines: [{ engine: 'mysql', client: { available: true, command: 'mysql' }, dump: { available: true, command: 'mysqldump' } }], checkedAt: '2026-08-03T07:30:00.000Z', installer: { supported: true, packages: [] } })
  async dependencyStatus(@Req() req: FastifyRequest) { this.auth.requireSession(req); return { ...(await this.backups.dependencyDiagnostics()), installer: this.tools.availablePackages() }; }
  @Get('dependencies')
  @ApiOperation({ summary: 'Read detailed database tool status. Administrator only.' })
  @ApiExampleResponse(200, 'Detailed bundled tool status.', { status: { ok: true, engines: [{ engine: 'mysql', client: { available: true, command: 'mysql' }, dump: { available: true, command: 'mysqldump' } }] }, installer: { supported: true, packages: [] } })
  dependencies(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return { status: this.backups.dependencyStatus(), installer: this.tools.availablePackages() }; }
  @Post('dependencies/install')
  @Audited('tools.install')
  @ApiOperation({ summary: 'Start installation of missing bundled database tools.' })
  @ApiExampleResponse(201, 'Tool installation job queued.', { id: 'install_01HXYZ123', package: 'mariadb', version: '11.8.6', state: 'queued', message: 'Preparing the official database tool package', bytesDownloaded: 0, totalBytes: null, percent: 0, startedAt: '2026-08-03T07:30:00.000Z', updatedAt: '2026-08-03T07:30:00.000Z' })
  installDependencies(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.tools.startInstall(); }
  @Post('dependencies/repair')
  @Audited('tools.repair')
  @ApiOperation({ summary: 'Repair bundled database tools by replacing the managed files.' })
  @ApiExampleResponse(201, 'Tool repair job queued.', { id: 'install_01HXYZ123', package: 'mariadb', version: '11.8.6', state: 'queued', repair: true, removed: true, percent: 0 })
  repairDependencies(@Req() req: FastifyRequest) { this.auth.requireAdmin(req); return this.tools.repair(); }
  @Get('dependencies/install/:id')
  @ApiParam({ name: 'id', description: 'Tool installation job ID.' })
  @ApiOperation({ summary: 'Read the status of a tool installation job.' })
  @ApiExampleResponse(200, 'Tool installation progress.', { id: 'install_01HXYZ123', package: 'mariadb', version: '11.8.6', state: 'downloading', message: 'Downloading the official MariaDB client package', bytesDownloaded: 33554432, totalBytes: 92274688, percent: 36, startedAt: '2026-08-03T07:30:00.000Z', updatedAt: '2026-08-03T07:30:08.000Z' })
  dependencyInstallStatus(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.tools.status(id); }
  @Get('connections')
  @ApiOperation({ summary: 'List database connections with search and pagination.' })
  @ApiExampleResponse(200, 'Paginated database connections. Passwords are never returned.', { items: [{ id: 'conn_01HXYZ123', name: 'Production MySQL', engine: 'mysql', host: '127.0.0.1', port: 3306, username: 'backup_user', database: 'application_db', databaseScope: 'selected', databases: ['application_db'], ssl: false, createdAt: '2026-08-03T07:00:00.000Z' }], total: 1, page: 1, pageSize: 25, pageCount: 1 })
  connections(@Req() req: FastifyRequest) { this.auth.requireSession(req); const query = (req as any).query || {}; return this.backups.listConnectionsPage(query); }
  @Post('connections')
  @Audited('connection.save')
  @ApiOperation({ summary: 'Create or update an encrypted database connection.' })
  @ApiExampleResponse(201, 'Database connection saved. The password is encrypted and omitted from the response.', { id: 'conn_01HXYZ123', name: 'Production MySQL', engine: 'mysql', host: '127.0.0.1', port: 3306, username: 'backup_user', database: 'application_db', databaseScope: 'selected', databases: ['application_db'], ssl: false, createdAt: '2026-08-03T07:00:00.000Z' })
  saveConnection(@Req() req: FastifyRequest, @Body() body: DatabaseConnectionDto) {
    const session = this.auth.requireAdmin(req); const result = this.backups.saveConnection(body);
    // Audit metadata never includes the password.
    this.system.audit(session.user_id, 'connection.save', 'database_connection', result?.id, { name: body.name, engine: body.engine || 'mysql', host: body.host, created: !body.id });
    return result;
  }
  @Post('connections/test')
  @Audited('connection.test')
  @ApiOperation({ summary: 'Test database credentials before saving them.' })
  @ApiExampleResponse(201, 'Connection test result.', { ok: true, message: 'Database connection successful' })
  testConnection(@Req() req: FastifyRequest, @Body() body: DatabaseConnectionDto) { this.auth.requireAdmin(req); return this.backups.testConnection(body); }
  @Get('connections/:id/databases')
  @ApiParam({ name: 'id', description: 'Database connection ID.' })
  @ApiOperation({ summary: 'Discover databases visible to a connection.' })
  @ApiExampleResponse(200, 'Databases visible to the configured account.', { databases: ['application_db', 'reporting_db'] })
  databases(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.backups.listAvailableDatabases(id); }
  @Get('connections/:id/references')
  @ApiParam({ name: 'id', description: 'Database connection ID.' })
  @ApiOperation({ summary: 'Count what still references a database connection before deleting it.' })
  @ApiExampleResponse(200, 'Blocking references must be removed first; history references can be kept by archiving.', { kind: 'connection', id: 'conn_01HXYZ123', name: 'Production MySQL', archived: false, blocking: { schedules: 1 }, history: { runs: 42 } })
  connectionReferences(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.backups.connectionReferences(id); }
  @Delete('connections/:id')
  @Audited('connection.delete', 'database_connection')
  @ApiParam({ name: 'id', description: 'Database connection ID.' })
  @ApiOperation({ summary: 'Delete a database connection, or archive it when run history references it.', description: 'Returns 409 with reference counts while schedules use the connection, or while run history references it and the body does not include mode "archive" and the exact name.' })
  @ApiExampleResponse(200, 'Database connection deleted or archived.', { ok: true, archived: false })
  deleteConnection(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: DeleteReferenceDto) {
    const session = this.auth.requireAdmin(req); const result = this.backups.deleteConnection(id, body || {});
    this.system.audit(session.user_id, result.archived ? 'connection.archive' : 'connection.delete', 'database_connection', id, { name: result.name, references: result.references.history });
    return { ok: true, archived: result.archived };
  }
  @Get('jobs')
  @ApiOperation({ summary: 'List backup schedules with search and pagination.' })
  @ApiExampleResponse(200, 'Paginated backup schedules.', { items: [{ id: 'job_01HXYZ123', name: 'Nightly production backup', databaseConnectionId: 'conn_01HXYZ123', storageTargetId: 'storage_01HXYZ123', databaseScope: 'selected', databases: ['application_db'], databaseLayout: 'single', backupLayout: 'single', backupObjects: { views: true, routines: true, triggers: true, events: true }, insertMode: 'extended', cronExpression: '0 2 * * *', timezone: 'Asia/Jakarta', enabled: true, compression: 'gzip', backupEncryption: 'none', retentionCount: 7, retryCount: 2, retryDelaySeconds: 300, overlapPolicy: 'skip', filenamePrefix: 'production-backup', nextRunAt: '2026-08-04T19:00:00.000Z', lastRunAt: null, createdAt: '2026-08-03T07:00:00.000Z', databaseConnectionIds: ['conn_01HXYZ123'], storageTargetIds: ['storage_01HXYZ123'], databaseSelections: [{ connectionId: 'conn_01HXYZ123', databases: ['application_db'] }] }], total: 1, page: 1, pageSize: 25, pageCount: 1, activeTotal: 1 })
  jobs(@Req() req: FastifyRequest) { this.auth.requireSession(req); const query = (req as any).query || {}; return this.backups.listJobsPageV2(query); }
  @Post('jobs')
  @Audited('schedule.save')
  @ApiOperation({ summary: 'Create or update a backup schedule.' })
  @ApiExampleResponse(201, 'Backup schedule saved.', { id: 'job_01HXYZ123', name: 'Nightly production backup', databaseConnectionIds: ['conn_01HXYZ123'], storageTargetIds: ['storage_01HXYZ123'], databaseScope: 'selected', databaseSelections: [{ connectionId: 'conn_01HXYZ123', databases: ['application_db'] }], backupLayout: 'single', insertMode: 'single-row', compression: 'gzip', enabled: true, cronExpression: '0 2 * * *', timezone: 'Asia/Jakarta', nextRunAt: '2026-08-04T19:00:00.000Z' })
  saveJob(@Req() req: FastifyRequest, @Body() body: BackupJobDto) { this.auth.requireAdmin(req); return this.backups.saveJobV2(body); }
  @Get('jobs/:id/runs')
  @ApiParam({ name: 'id', description: 'Backup schedule ID.' })
  @ApiOperation({ summary: 'List completed and failed runs for one schedule.' })
  @ApiExampleResponse(200, 'Paginated downloadable successful backups for the schedule.', { items: [{ id: 'run_01HXYZ123', jobId: 'job_01HXYZ123', jobName: 'Nightly production backup', status: 'success', startedAt: '2026-08-03T19:00:00.000Z', finishedAt: '2026-08-03T19:00:38.000Z', filename: 'production-backup-2026-08-03.sql.gz', storageTargetName: 'Local archive', sizeBytes: 345200000, sha256: 'sha256-hash', verificationStatus: 'passed', databases: ['application_db'] }], total: 1, page: 1, pageSize: 25, pageCount: 1 })
  jobRuns(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireSession(req); const query = (req as any).query || {}; return this.backups.runsForJobPage(id, query); }
  @Get('jobs/:id/references')
  @ApiParam({ name: 'id', description: 'Backup schedule ID.' })
  @ApiOperation({ summary: 'Count what still references a backup schedule before deleting it.' })
  @ApiExampleResponse(200, 'Blocking references must be removed first; history references can be kept by archiving.', { kind: 'schedule', id: 'job_01HXYZ123', name: 'Nightly production backup', archived: false, blocking: {}, history: { runs: 42 } })
  jobReferences(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.backups.jobReferences(id); }
  @Delete('jobs/:id')
  @Audited('schedule.delete', 'backup_job')
  @ApiParam({ name: 'id', description: 'Backup schedule ID.' })
  @ApiOperation({ summary: 'Delete a backup schedule, or archive it when it has runs.', description: 'A schedule with runs is archived (disabled and hidden; runs stay listed and downloadable) only when the body includes mode "archive" and the exact name; otherwise 409 with reference counts.' })
  @ApiExampleResponse(200, 'Backup schedule deleted or archived.', { ok: true, archived: true })
  deleteJob(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: DeleteReferenceDto) {
    const session = this.auth.requireAdmin(req); const result = this.backups.deleteJob(id, body || {});
    this.system.audit(session.user_id, result.archived ? 'schedule.archive' : 'schedule.delete', 'backup_job', id, { name: result.name, references: result.references.history });
    return { ok: true, archived: result.archived };
  }
  @Post('jobs/:id/run')
  @Audited('schedule.run', 'backup_job')
  @ApiParam({ name: 'id', description: 'Backup schedule ID.' })
  @ApiOperation({ summary: 'Run a backup schedule immediately.' })
  @ApiExampleResponse(201, 'Backup run started.', { id: 'run_01HXYZ123', jobId: 'job_01HXYZ123', status: 'running', startedAt: '2026-08-03T07:30:00.000Z' })
  run(@Req() req: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireAdmin(req); return this.withDisconnect(req, signal => signal ? this.backups.runNow(id, { userId: session.user_id }, signal) : this.backups.runNow(id, { userId: session.user_id })); }
  @Get('processes')
  @ApiOperation({ summary: 'List live and recently completed backup processes.' })
  @ApiExampleResponse(200, 'Live and recent process state.', { items: [{ id: 'run_01HXYZ123', jobId: 'job_01HXYZ123', jobName: 'Nightly production backup', status: 'running', stage: 'dumping', startedAt: '2026-08-03T07:30:00.000Z', updatedAt: '2026-08-03T07:30:08.000Z', logs: ['Backup started', 'Dumping selected databases'] }], updatedAt: '2026-08-03T07:30:08.000Z' })
  processes(@Req() req: FastifyRequest) { const session = this.auth.requireSession(req); return this.backups.liveProcesses(session.role); }
  @Get('runs')
  @ApiOperation({ summary: 'List backup history with search and pagination.' })
  @ApiExampleResponse(200, 'Paginated backup history with unresolved failure count.', { items: [{ id: 'run_01HXYZ123', jobId: 'job_01HXYZ123', jobName: 'Nightly production backup', status: 'success', startedAt: '2026-08-03T02:00:00.000Z', finishedAt: '2026-08-03T02:00:38.000Z', filename: 'production-backup-2026-08-03.sql.gz', sizeBytes: 345200000, verificationStatus: 'passed', databases: ['application_db'] }], total: 1, page: 1, pageSize: 25, pageCount: 1, successTotal: 1, failedTotal: 2, attentionTotal: 0 })
  runs(@Req() req: FastifyRequest) { this.auth.requireSession(req); const query = (req as any).query || {}; return this.backups.runsPage(query); }
  @Get('runs/activity')
  @ApiOperation({ summary: 'Read daily backup success activity for the Overview calendar.' })
  @ApiExampleResponse(200, 'Daily backup activity for the requested date range.', { from: '2026-02-01', to: '2026-08-01', days: [{ date: '2026-07-31', success: 1, failed: 0, running: 0, total: 1 }], successTotal: 1, failedTotal: 0, runningTotal: 0 })
  activity(@Req() req: FastifyRequest) { this.auth.requireSession(req); return this.backups.backupActivity((req as any).query || {}); }
  @Post('runs/reconcile')
  @Audited('backup.artifacts.reconcile')
  @ApiOperation({ summary: 'Reconcile historical backup records with their storage files. Administrator only.' })
  @ApiExampleResponse(201, 'Historical backup reconciliation completed.', { ok: true, checked: 42, expired: 17, available: 24, errors: 1, errorItems: [], completedAt: '2026-08-18T03:00:00.000Z' })
  async reconcileRuns(@Req() req: FastifyRequest) { const session = this.auth.requireAdmin(req); const result = await this.backups.reconcileMissingArtifacts(); this.system.audit(session.user_id, 'backup.artifacts.reconcile', undefined, undefined, { checked: result.checked, expired: result.expired, errors: result.errors }); return result; }
  @Post('runs/:id/download/prepare')
  @Audited('backup.download.prepare', 'backup_run')
  @ApiParam({ name: 'id', description: 'Backup run ID.' })
  @ApiOperation({ summary: 'Prepare a backup download and report progress.' })
  @ApiExampleResponse(201, 'Download preparation started.', { id: 'download_01HXYZ123', runId: 'run_01HXYZ123', filename: 'production-backup-2026-08-03.sql.gz', state: 'preparing', percent: 0, stage: 'checking', message: 'Checking backup availability', updatedAt: 1754206200000 })
  prepareDownload(@Req() req: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireOperator(req, true); return this.backups.startDownloadPreparation(id, session.user_id); }
  @Get('downloads/:id/status')
  @ApiParam({ name: 'id', description: 'Download preparation ID.' })
  @ApiOperation({ summary: 'Read backup download preparation progress.' })
  @ApiExampleResponse(200, 'Download preparation progress.', { id: 'download_01HXYZ123', runId: 'run_01HXYZ123', filename: 'production-backup-2026-08-03.sql.gz', state: 'ready', percent: 100, stage: 'ready', message: 'Ready to download', updatedAt: 1754206230000 })
  downloadStatus(@Req() req: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireSession(req); return this.backups.getDownloadPreparation(id, session.user_id); }
  @Get('downloads/:id/file')
  @Audited('backup.download')
  @ApiParam({ name: 'id', description: 'Download preparation ID.' })
  @ApiOperation({ summary: 'Download a prepared backup archive.' })
  @ApiFileResponse('Prepared backup archive.')
  async preparedDownload(@Req() req: FastifyRequest, @Param('id') id: string, @Res() reply: FastifyReply) {
    const session = this.auth.requireOperator(req, false);
    const result = this.backups.takePreparedDownload(id, session.user_id);
    try {
      this.system.audit(session.user_id, 'backup.download', 'backup_run', result.runId, { filename: result.filename, method: 'prepared' });
    } catch (error) {
      // Never deliver an unaudited archive, and never leave the prepared copy behind.
      if (result.cleanup) { try { fs.rmSync(result.path, { force: true }); fs.rmSync(result.path.replace(/[\\/][^\\/]+$/, ''), { recursive: true, force: true }); } catch {} }
      throw error;
    }
    const filename = result.filename.replace(/["\r\n]/g, '_');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    reply.header('X-VaultBack-Verification', result.verification);
    reply.header('X-VaultBack-Archive-Check', result.archiveCheck);
    reply.type('application/octet-stream');
    const stream = fs.createReadStream(result.path);
    if (result.cleanup) stream.once('close', () => { try { fs.rmSync(result.path, { force: true }); fs.rmSync(result.path.replace(/[\\/][^\\/]+$/, ''), { recursive: true, force: true }); } catch {} });
    return reply.send(stream);
  }
  @Get('runs/:id/download')
  @Audited('backup.download', 'backup_run')
  @ApiParam({ name: 'id', description: 'Backup run ID.' })
  @ApiOperation({ summary: 'Download a completed backup archive.' })
  @ApiFileResponse('Completed backup archive.')
  async download(@Req() req: FastifyRequest, @Param('id') id: string, @Res() reply: FastifyReply) {
    const session = this.auth.requireOperator(req, false);
    const result = await this.backups.downloadRun(id);
    this.system.audit(session.user_id, 'backup.download', 'backup_run', id, { filename: result.filename, method: 'direct' });
    const filename = result.filename.replace(/["\r\n]/g, '_');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    reply.header('X-VaultBack-Verification', result.verification);
    reply.header('X-VaultBack-Archive-Check', result.archiveCheck);
    reply.type('application/octet-stream');
    const stream = fs.createReadStream(result.path);
    if (result.cleanup) stream.once('close', () => { try { fs.rmSync(result.path, { force: true }); fs.rmSync(result.path.replace(/[\\/][^\\/]+$/, ''), { recursive: true, force: true }); } catch {} });
    return reply.send(stream);
  }
  @Post('runs/:id/restore/preflight')
  @Audited('backup.restore.preflight', 'backup_run')
  @ApiParam({ name: 'id', description: 'Backup run ID.' })
  @ApiOperation({ summary: 'Check a restore before it runs: target existence, size and object counts, free space, checksum status and the recorded object list. Changes nothing.' })
  @ApiExampleResponse(201, 'Preflight result.', { runId: 'run_01HXYZ123', passed: true, mode: 'overwrite', targets: [{ database: 'application_db', exists: true, sizeBytes: 1048576, tables: 12, views: 1, routines: 0, triggers: 0, events: 0 }], artifact: { filename: 'application_db.sql.gz', checksum: 'recorded' }, freeSpace: { localBytes: 1073741824, requiredLocalBytes: 2097152, destinationBytes: null }, safetyDump: { required: true, databases: ['application_db'], keep: 3 }, checks: [{ id: 'target', status: 'pass', message: 'application_db exists on Staging and will be overwritten after a verified safety dump' }] })
  preflightRestore(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: RestorePreflightDto) { this.auth.requireAdmin(req); return this.backups.preflightRestore(id, body); }
  @Post('runs/:id/restore')
  @Audited('backup.restore', 'backup_run')
  @ApiParam({ name: 'id', description: 'Backup run ID.' })
  @ApiOperation({ summary: 'Restore a backup into an existing or new database.' })
  @ApiExampleResponse(201, 'Restore completed.', { ok: true, mode: 'new', database: 'application_db_restored', verified: true, message: 'Backup restored successfully' })
  restore(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: RestoreDto) { const session = this.auth.requireAdmin(req); return this.backups.restoreRun(id, body, { userId: session.user_id }); }
  @Post('runs/:id/retry')
  @Audited('backup.retry', 'backup_run')
  @ApiParam({ name: 'id', description: 'Backup run ID.' })
  @ApiOperation({ summary: 'Retry a failed backup run.' })
  @ApiExampleResponse(201, 'Retry started.', { id: 'run_01HXYZ456', jobId: 'job_01HXYZ123', status: 'running', startedAt: '2026-08-03T07:35:00.000Z' })
  retry(@Req() req: FastifyRequest, @Param('id') id: string) { const session = this.auth.requireAdmin(req); return this.withDisconnect(req, signal => signal ? this.backups.retryRun(id, { userId: session.user_id }, signal) : this.backups.retryRun(id, { userId: session.user_id })); }
  @Get('runs/:id/verification')
  @ApiParam({ name: 'id', description: 'Backup run ID.' })
  @ApiOperation({ summary: 'Read backup verification results.' })
  @ApiExampleResponse(200, 'Backup verification reports.', [{ id: 'verification_01HXYZ123', runId: 'run_01HXYZ123', kind: 'archive', status: 'passed', message: 'Archive contents verified', details: {}, createdAt: '2026-08-03T02:00:38.000Z' }])
  verification(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireSession(req); return this.backups.verificationReport(id); }
}
