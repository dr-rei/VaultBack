export const FULL_IMPORT_ROUTE = '/api/settings/import/full';
export const DEFAULT_IMPORT_BODY_LIMIT_MB = 256;

// A full configuration package carries the whole control-plane database, so it
// is far larger than Fastify's 1 MiB default. Only this route gets the larger
// limit; every other route keeps the default.
export function importBodyLimitBytes() {
  const parsed = Number.parseInt(String(process.env.IMPORT_BODY_LIMIT_MB ?? ''), 10);
  const megabytes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IMPORT_BODY_LIMIT_MB;
  return megabytes * 1024 * 1024;
}

/** Returns a rejection for a request that may not upload a full import, or null to let it through. */
export type ImportRequestGate = (request: any) => { statusCode: number; message: string } | null;
type RouteHook = (request: any, reply: any) => unknown;
type RouteOptions = { url?: string; path?: string; method?: string | string[]; bodyLimit?: number; onRequest?: RouteHook | RouteHook[] };
type RouteHookTarget = { addHook(name: 'onRoute', hook: (route: RouteOptions) => void): unknown };

// Must run before the routes are registered (before app.init()/app.listen()).
// The optional gate runs in onRequest, before Fastify reads the body, so an
// unauthenticated or cross-site request cannot make the server buffer and parse
// a body up to the raised limit; the controller still performs its full checks.
export function applyImportBodyLimit(server: RouteHookTarget, limit = importBodyLimitBytes(), gate?: ImportRequestGate) {
  server.addHook('onRoute', route => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if ((route.url || route.path) !== FULL_IMPORT_ROUTE || !methods.includes('POST')) return;
    route.bodyLimit = limit;
    if (!gate) return;
    const check: RouteHook = async (request, reply) => {
      const rejection = gate(request);
      if (rejection) { reply.code(rejection.statusCode).send({ statusCode: rejection.statusCode, message: rejection.message }); return reply; }
    };
    const existing = route.onRequest;
    route.onRequest = existing ? [...(Array.isArray(existing) ? existing : [existing]), check] : [check];
  });
}
