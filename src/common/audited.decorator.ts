import { SetMetadata } from '@nestjs/common';

export const AUDITED_ROUTE = 'vaultback:audited-route';
export type AuditedRouteOptions = { action: string; entityType?: string };

/**
 * Names the audit action for a route. Every mutating route (and every download) carries one; a test enforces it.
 * The audit interceptor writes a row with this action, the actor, IP and outcome whenever the handler does not
 * write its own, more detailed row. Request bodies are never recorded.
 */
export const Audited = (action: string, entityType?: string) => SetMetadata(AUDITED_ROUTE, { action, entityType } satisfies AuditedRouteOptions);
