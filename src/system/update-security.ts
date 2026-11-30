import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The release public key shipped with the application. It lives under scripts/ because every
// updater version copies that directory, so the pinned key is carried forward by each update.
export const DEFAULT_UPDATE_PUBLIC_KEY_FILE = path.join('scripts', 'release-keys', 'update-public-key.pem');
export const UPDATE_KEY_MISSING_MESSAGE = 'In-app updates are disabled: no update signing public key is configured. Set UPDATE_PUBLIC_KEY or UPDATE_PUBLIC_KEY_FILE, or install a release that ships scripts/release-keys/update-public-key.pem. You can still update with the release install scripts.';
// A lock older than this is stale whatever its owner says; an update normally finishes in minutes.
export const UPDATE_LOCK_STALE_MS = 2 * 60 * 60 * 1000;
// A lock whose owner process has exited is stale after this grace period (covers the hand-off
// from the server, which exits right after spawning the updater, to the updater process).
export const UPDATE_LOCK_DEAD_OWNER_GRACE_MS = 5 * 60 * 1000;

export type UpdatePublicKey = { key: crypto.KeyObject; source: string };
export type UpdateLock = { pid: number; host: string; targetVersion: string; startedAt: string };

function keyFromText(text: string): crypto.KeyObject {
  const value = text.trim().replace(/\\n/g, '\n');
  if (value.includes('-----BEGIN')) return crypto.createPublicKey(value);
  const der = Buffer.from(value, 'base64');
  // A bare 32-byte Ed25519 public key: wrap it in the fixed SPKI prefix.
  if (der.length === 32) return crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), der]), format: 'der', type: 'spki' });
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

// Returns the pinned Ed25519 public key, or null when none is configured. A configured key that
// cannot be parsed, or is not Ed25519, is an error rather than a silent fallback.
export function loadUpdatePublicKey(env: NodeJS.ProcessEnv = process.env, appRoot = process.cwd()): UpdatePublicKey | null {
  let text = ''; let source = '';
  if (String(env.UPDATE_PUBLIC_KEY || '').trim()) { text = String(env.UPDATE_PUBLIC_KEY); source = 'UPDATE_PUBLIC_KEY'; }
  else if (String(env.UPDATE_PUBLIC_KEY_FILE || '').trim()) {
    const file = path.resolve(appRoot, String(env.UPDATE_PUBLIC_KEY_FILE).trim());
    if (!fs.existsSync(file)) throw new Error('UPDATE_PUBLIC_KEY_FILE does not exist.');
    text = fs.readFileSync(file, 'utf8'); source = 'UPDATE_PUBLIC_KEY_FILE';
  } else {
    const file = path.join(appRoot, DEFAULT_UPDATE_PUBLIC_KEY_FILE);
    if (!fs.existsSync(file)) return null;
    text = fs.readFileSync(file, 'utf8'); source = DEFAULT_UPDATE_PUBLIC_KEY_FILE.replace(/\\/g, '/');
  }
  let key: crypto.KeyObject;
  try { key = keyFromText(text); } catch { throw new Error(`The update signing public key from ${source} could not be parsed.`); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`The update signing public key from ${source} must be an Ed25519 key.`);
  return { key, source };
}

// Verifies a detached Ed25519 signature (base64 text) over the exact manifest bytes.
export function verifyManifestSignature(manifest: Buffer | string, signature: string, publicKey: crypto.KeyObject) {
  const encoded = String(signature || '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== 64) return false;
  try { return crypto.verify(null, Buffer.isBuffer(manifest) ? manifest : Buffer.from(manifest, 'utf8'), publicKey, bytes); } catch { return false; }
}

// Artifacts must come from the host that serves the manifest, or from a host the operator listed.
export function allowedArtifactHosts(manifestUrl: string, env: NodeJS.ProcessEnv = process.env) {
  const extra = String(env.UPDATE_ARTIFACT_HOSTS || '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
  return [...new Set([new URL(manifestUrl).hostname.toLowerCase(), ...extra])];
}

export function isAllowedArtifactUrl(url: string, hosts: string[]) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && hosts.includes(parsed.hostname.toLowerCase());
  } catch { return false; }
}

// The update script gets only what it needs to run node, npm, tar and pm2 and reach the network.
// Credentials, the encryption key and every other application setting stay out of its environment.
const UPDATE_ENVIRONMENT_NAMES = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'LANG', 'LC_ALL', 'TZ', 'PM2_HOME', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

export function minimalUpdateEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && UPDATE_ENVIRONMENT_NAMES.includes(name.toUpperCase())) result[name] = value;
  return result;
}

function processRunning(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; }
}

export function readUpdateLock(file: string): UpdateLock | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as UpdateLock; } catch { return null; }
}

export function isUpdateLockStale(lock: UpdateLock | null, file: string, now = Date.now()) {
  let started = Date.parse(String(lock?.startedAt || ''));
  if (!Number.isFinite(started)) { try { started = fs.statSync(file).mtimeMs; } catch { return true; } }
  const age = now - started;
  if (age > UPDATE_LOCK_STALE_MS) return true;
  const sameHost = lock?.host === os.hostname();
  return Boolean(sameHost && age > UPDATE_LOCK_DEAD_OWNER_GRACE_MS && !processRunning(Number(lock?.pid)));
}

// True when a live (not stale) update lock exists.
export function updateLockHeld(file: string, now = Date.now()) {
  if (!fs.existsSync(file)) return false;
  return !isUpdateLockStale(readUpdateLock(file), file, now);
}

// Creates the lock atomically. Returns false while another update holds a live lock; a stale lock is replaced.
export function acquireUpdateLock(file: string, targetVersion: string, now = Date.now()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = `${JSON.stringify({ pid: process.pid, host: os.hostname(), targetVersion, startedAt: new Date(now).toISOString() } satisfies UpdateLock)}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, body); } finally { fs.closeSync(fd); }
      return true;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      if (!isUpdateLockStale(readUpdateLock(file), file, now)) return false;
      fs.rmSync(file, { force: true });
    }
  }
  return false;
}

export function releaseUpdateLock(file: string) {
  fs.rmSync(file, { force: true });
}
