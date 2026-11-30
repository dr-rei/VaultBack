import { CallHandler, ExecutionContext, HttpException, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, catchError, tap, throwError } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { DatabaseService } from '../database/database.service';
import { AuditRequestContext, runWithAuditContext } from './audit-context';
import { AUDITED_ROUTE, AuditedRouteOptions } from './audited.decorator';

/**
 * Records every @Audited route: actor, client IP, outcome, route and path ID. Handlers that write their own
 * audit row (with richer metadata) are not recorded twice. A failure gets its own row unless the handler
 * already recorded the failure. Failed requests with no signed-in actor (for example an expired session)
 * are not recorded except 403s, so anonymous clients cannot grow the log; login failures are recorded by
 * AuthService itself.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(private readonly reflector: Reflector, private readonly store: DatabaseService, private readonly auth: AuthService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest();
    const route = this.reflector.get<AuditedRouteOptions | undefined>(AUDITED_ROUTE, context.getHandler());
    const auditContext: AuditRequestContext = { ip: request?.ip ? String(request.ip).slice(0, 64) : null, explicitRows: 0, explicitFailure: false };
    // Resolve the actor before the handler runs: logout and password changes end the session.
    let actor: { user_id: string; username: string; token_id?: string } | null = null;
    if (route) { try { actor = this.auth.getSession(request); } catch { actor = null; } }
    return new Observable(subscriber => runWithAuditContext(auditContext, () => next.handle().pipe(
      tap(() => { if (route && !auditContext.explicitRows) this.record(route, request, actor, 'success'); }),
      catchError(error => {
        const status = error instanceof HttpException ? error.getStatus() : 500;
        if (route && !auditContext.explicitFailure && (actor || status === 403)) this.record(route, request, actor, 'failure', status, error);
        return throwError(() => error);
      })
    ).subscribe(subscriber)));
  }

  private record(route: AuditedRouteOptions, request: any, actor: { user_id: string; username: string; token_id?: string } | null, outcome: 'success' | 'failure', status?: number, error?: unknown) {
    try {
      const params = request?.params && typeof request.params === 'object' ? request.params : {};
      const entityId = typeof params.id === 'string' ? params.id : null;
      const routePath = String(request?.routeOptions?.url || request?.routerPath || String(request?.url || '').split('?')[0]).slice(0, 200);
      const metadata: Record<string, unknown> = { method: String(request?.method || ''), route: routePath };
      // Requests made with an API token name the token (its ID, never its value).
      if (actor?.token_id) metadata.apiTokenId = actor.token_id;
      if (outcome === 'failure') {
        metadata.status = status;
        const message = error instanceof Error ? error.message : '';
        if (message && status !== undefined && status < 500) metadata.error = message.slice(0, 200);
      }
      this.store.appendAudit({ userId: actor?.user_id || null, actorName: actor?.username || null, action: route.action, entityType: entityId ? route.entityType || null : null, entityId, metadata, outcome });
    } catch (writeError: any) {
      this.logger.error(`Audit row for ${route.action} could not be written: ${String(writeError?.message || writeError)}`);
    }
  }
}
