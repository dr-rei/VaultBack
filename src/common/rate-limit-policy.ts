export type RateLimitBucket = 'auth' | 'events' | 'api';

export const AUTH_RATE_LIMIT = { max: 10, timeWindow: '15 minutes' } as const;
export const EVENTS_RATE_LIMIT = { max: 30, timeWindow: '1 minute' } as const;

// Chooses the rate-limit bucket for a request. Login (both steps) and setup always use the authentication bucket,
// in every environment. Unauthenticated event-stream attempts get their own bucket so they cannot use up
// the login allowance; authenticated streams are limited per user and session by RealtimeService instead.
// The general API bucket applies in production only. Static files are never limited.
export function rateLimitBucket(requestPath: string, hasSession: () => boolean, production: boolean): RateLimitBucket | null {
  if (!requestPath.startsWith('/api/')) return null;
  if (/^\/api\/auth\/(login|login\/mfa|setup)$/.test(requestPath)) return 'auth';
  if (requestPath === '/api/events') return hasSession() ? null : 'events';
  return production ? 'api' : null;
}
