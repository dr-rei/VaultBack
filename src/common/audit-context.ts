import { AsyncLocalStorage } from 'node:async_hooks';

// Per-request audit context. The audit interceptor opens it around each route handler; the audit writer
// reads the client IP from it and marks that the handler wrote its own audit row, so the interceptor does
// not add a generic one. Work outside a request (schedulers) has no context and records no IP.
export type AuditRequestContext = { ip: string | null; explicitRows: number; explicitFailure: boolean };

const storage = new AsyncLocalStorage<AuditRequestContext>();

export function runWithAuditContext<T>(context: AuditRequestContext, callback: () => T) {
  return storage.run(context, callback);
}

export function currentAuditContext() {
  return storage.getStore();
}
