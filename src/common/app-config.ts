import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_RATE_LIMIT_PER_MINUTE = 800;

export type RuntimeEnvironment = 'development' | 'production';

function readEnvFileValue(key: string) {
  try {
    const file = fs.readFileSync(path.resolve(process.cwd(), '.env'), 'utf8');
    const line = file.split(/\r?\n/).find(item => new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\s*=`).test(item));
    if (!line) return '';
    const value = line.slice(line.indexOf('=') + 1).trim();
    return value.replace(/^(['"])(.*)\1$/, '$2');
  } catch {
    return '';
  }
}

export function configuredEnvValue(key: string) {
  return readEnvFileValue(key) || String(process.env[key] || '').trim();
}

function normalizeEnvironment(value: unknown): RuntimeEnvironment {
  return String(value || '').trim().toLowerCase() === 'production' ? 'production' : 'development';
}

// The deployment .env is the durable application setting. This also prevents
// a stale NODE_ENV value saved by PM2 from overriding a GUI change on restart.
const startupEnvironment = normalizeEnvironment(configuredEnvValue('NODE_ENV'));

function positiveInteger(value: unknown, fallback: number) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isProductionEnvironment() {
  return startupEnvironment === 'production';
}

export function environmentName() {
  return startupEnvironment;
}

export function rateLimitPerMinute() {
  return positiveInteger(process.env.RATE_LIMIT_PER_MINUTE, DEFAULT_RATE_LIMIT_PER_MINUTE);
}

export function maxLoginSessionsPerUser() {
  const configured = positiveInteger(process.env.MAX_LOGIN_SESSIONS_PER_USER, 0);
  return configured === 0 ? 0 : configured;
}

// MFA_REQUIRED_FOR_ADMINS=true blocks administrator actions for administrators who have not enrolled in
// two-factor authentication (they can still sign in and enrol). Off by default so an upgrade never locks
// existing administrators out.
export function mfaRequiredForAdmins() {
  return ['true', '1', 'yes', 'on'].includes(String(process.env.MFA_REQUIRED_FOR_ADMINS || '').trim().toLowerCase());
}

// API tokens always expire. API_TOKEN_MAX_LIFETIME_DAYS (default 90) caps the lifetime a user can choose;
// values above 365 count as 365 so a typo cannot create practically permanent credentials.
export const DEFAULT_API_TOKEN_MAX_LIFETIME_DAYS = 90;
export const API_TOKEN_LIFETIME_CEILING_DAYS = 365;
export function apiTokenMaxLifetimeDays() {
  return Math.min(API_TOKEN_LIFETIME_CEILING_DAYS, positiveInteger(process.env.API_TOKEN_MAX_LIFETIME_DAYS, DEFAULT_API_TOKEN_MAX_LIFETIME_DAYS));
}

export type TrustProxySetting = boolean | number | string[];

// TRUST_PROXY tells Fastify which reverse proxies may set X-Forwarded-For, so rate limits and audit rows
// see the real client address. Unset or `false` trusts no proxy: every client is the socket address.
// `true` trusts every hop (only safe when nothing can reach VaultBack except through the proxy), a number
// trusts that many hops, and a comma-separated list trusts those addresses or CIDR ranges.
export function trustProxySetting(value: unknown = process.env.TRUST_PROXY): TrustProxySetting {
  const text = String(value ?? '').trim();
  const lower = text.toLowerCase();
  if (!text || lower === 'false' || lower === '0') return false;
  if (lower === 'true') return true;
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  const entries = text.split(',').map(item => item.trim()).filter(Boolean);
  for (const entry of entries) if (!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(entry) && !['loopback', 'linklocal', 'uniquelocal'].includes(entry)) throw new Error(`TRUST_PROXY entry "${entry.slice(0, 64)}" is not an IP address, CIDR range, hop count, true or false.`);
  return entries;
}

export function trustProxyDescription() {
  try {
    const setting = trustProxySetting();
    if (setting === false) return 'No proxy trusted; client address is the socket address';
    if (setting === true) return 'Every proxy hop trusted';
    if (typeof setting === 'number') return `${setting} proxy hop${setting === 1 ? '' : 's'} trusted`;
    return `Trusted proxies: ${setting.join(', ')}`;
  } catch {
    return 'Invalid TRUST_PROXY setting';
  }
}
