import { Controller, Get, Req, Res } from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthService } from '../auth/auth.service';
import { MetricsService } from './metrics.service';

@Controller('metrics')
@ApiTags('Metrics')
@ApiBearerAuth()
export class MetricsController {
  constructor(private readonly auth: AuthService, private readonly metrics: MetricsService) {}

  // Scrapers authenticate with an API token (`Authorization: Bearer vbt_...`); any scope works, read is
  // enough. A signed-in browser session is accepted too. Metrics carry counts, IDs and schedule names only.
  @Get()
  @ApiOperation({ summary: 'Prometheus metrics in text exposition format. Requires an API token (read scope is enough).' })
  @ApiProduces('text/plain')
  @ApiResponse({ status: 200, description: 'Prometheus text exposition format 0.0.4.' })
  @ApiResponse({ status: 401, description: 'Missing, invalid, expired or revoked token.' })
  scrape(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply?: FastifyReply): string {
    this.auth.requireSession(request);
    const body = this.metrics.render(new Date());
    // Headers are set only after authentication, so a 401 keeps its JSON content type.
    reply?.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').header('Cache-Control', 'no-store');
    return body;
  }
}
