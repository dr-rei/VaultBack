import crypto from 'node:crypto';

// Session cookies are bearer tokens. The database keeps only their SHA-256, so a copy of the
// SQLite file (or a backup of DATA_DIR) cannot be replayed as a live session.
export function hashSessionToken(token: string) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

export function isHashedSessionId(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
