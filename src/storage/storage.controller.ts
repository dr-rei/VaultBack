import { Body, Controller, Delete, Get, Param, Post, Req } from '@nestjs/common';
import { Audited } from '../common/audited.decorator';
import { FastifyRequest } from 'fastify';
import { AuthService } from '../auth/auth.service';
import { StorageService } from './storage.service';
import { DeleteReferenceDto, StorageTargetDto } from '../common/request-dtos';
import { SystemService } from '../system/system.service';
import { ApiCookieAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ApiCommonErrorResponses, ApiExampleResponse } from '../common/swagger-responses';

@Controller('api/storage')
@ApiTags('Storage targets')
@ApiCookieAuth('vb_session')
@ApiCommonErrorResponses()
export class StorageController {
  constructor(private readonly storage: StorageService, private readonly auth: AuthService, private readonly system: SystemService) {}
  @Get()
  @ApiOperation({ summary: 'List storage targets with search and pagination.' })
  @ApiExampleResponse(200, 'Paginated storage targets. Secret configuration values are omitted.', { items: [{ id: 'storage_01HXYZ123', name: 'Nightly off-site archive', type: 'local', createdAt: '2026-08-03T07:00:00.000Z' }], total: 1, page: 1, pageSize: 25, pageCount: 1 })
  list(@Req() req: FastifyRequest) { this.auth.requireSession(req); return this.storage.listPage((req as any).query || {}); }
  @Post()
  @Audited('storage.save')
  @ApiOperation({ summary: 'Create or update an encrypted storage target.' })
  @ApiExampleResponse(201, 'Storage target saved. Secrets are encrypted and omitted from the response.', { id: 'storage_01HXYZ123', name: 'Nightly off-site archive', type: 'local', createdAt: '2026-08-03T07:00:00.000Z' })
  save(@Req() req: FastifyRequest, @Body() body: StorageTargetDto) {
    const session = this.auth.requireAdmin(req); const result = this.storage.save(body);
    // Audit metadata names the target and type only; the configuration can hold credentials.
    this.system.audit(session.user_id, 'storage.save', 'storage_target', result?.id, { name: body.name, type: body.type, created: !body.id });
    return result;
  }
  @Post(':id/test')
  @Audited('storage.test', 'storage_target')
  @ApiParam({ name: 'id', description: 'Storage target ID.' })
  @ApiOperation({ summary: 'Test connectivity to a storage target.' })
  @ApiExampleResponse(201, 'Storage connectivity test result.', { ok: true, message: 'Storage connection successful' })
  async test(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.storage.test(this.storage.get(id)); }
  @Get('health')
  @ApiOperation({ summary: 'Read the health summary for all storage targets.' })
  @ApiExampleResponse(200, 'Storage health summary.', [{ id: 'storage_01HXYZ123', name: 'Nightly off-site archive', type: 'local', status: 'healthy', checkedAt: '2026-08-03T07:30:00.000Z', message: 'Storage is available' }])
  healthSummary(@Req() req: FastifyRequest) { this.auth.requireSession(req); return this.storage.healthSummary(); }
  @Post(':id/health')
  @Audited('storage.health_check', 'storage_target')
  @ApiParam({ name: 'id', description: 'Storage target ID.' })
  @ApiOperation({ summary: 'Run a health check for one storage target.' })
  @ApiExampleResponse(201, 'Storage health check result.', { id: 'storage_01HXYZ123', name: 'Nightly off-site archive', type: 'local', status: 'healthy', checkedAt: '2026-08-03T07:30:00.000Z', message: 'Storage is available' })
  async health(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.storage.health(this.storage.get(id)); }
  @Get(':id/references')
  @ApiParam({ name: 'id', description: 'Storage target ID.' })
  @ApiOperation({ summary: 'Count what still references a storage target before deleting it.' })
  @ApiExampleResponse(200, 'Blocking references must be removed first; history references can be kept by archiving.', { kind: 'storage', id: 'storage_01HXYZ123', name: 'Nightly off-site archive', archived: false, blocking: { schedules: 1 }, history: { runs: 42 } })
  references(@Req() req: FastifyRequest, @Param('id') id: string) { this.auth.requireAdmin(req); return this.storage.references(id); }
  @Delete(':id')
  @Audited('storage.delete', 'storage_target')
  @ApiParam({ name: 'id', description: 'Storage target ID.' })
  @ApiOperation({ summary: 'Delete a storage target, or archive it when run history references it.', description: 'Returns 409 with reference counts while schedules use the target, or while run history references it and the body does not include mode "archive" and the exact name.' })
  @ApiExampleResponse(200, 'Storage target deleted or archived.', { ok: true, archived: false })
  delete(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: DeleteReferenceDto) {
    const session = this.auth.requireAdmin(req); const result = this.storage.delete(id, body || {});
    this.system.audit(session.user_id, result.archived ? 'storage.archive' : 'storage.delete', 'storage_target', id, { name: result.name, references: result.references.history });
    return { ok: true, archived: result.archived };
  }
}
