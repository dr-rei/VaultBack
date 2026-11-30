import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';

jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), spawn: jest.fn() }));
import { spawn } from 'node:child_process';
import { DatabaseService } from '../src/database/database.service';
import { SystemService } from '../src/system/system.service';
import { SystemController } from '../src/system/system.controller';
import { acquireUpdateLock, allowedArtifactHosts, isAllowedArtifactUrl, isUpdateLockStale, loadUpdatePublicKey, minimalUpdateEnvironment, releaseUpdateLock, updateLockHeld, UPDATE_LOCK_STALE_MS, verifyManifestSignature } from '../src/system/update-security';

const MANIFEST_URL = 'https://updates.example.test/vaultback/latest.json';
const keys = crypto.generateKeyPairSync('ed25519');
const otherKeys = crypto.generateKeyPairSync('ed25519');
const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function manifestText(url = 'https://updates.example.test/vaultback/VaultBack-99.0.0.tar.gz') {
  const key = `${process.platform}-${process.arch}`;
  return `${JSON.stringify({ version: '99.0.0', channel: 'stable', releaseNotesUrl: 'https://updates.example.test/notes', artifacts: { [key]: { url, sha256: 'a'.repeat(64), bytes: 10 } } }, null, 2)}\n`;
}
const sign = (text: string, key = keys.privateKey) => crypto.sign(null, Buffer.from(text), key).toString('base64');

function respond(map: Record<string, { status?: number; body?: string }>) {
  return jest.fn(async (url: string) => {
    const entry = map[url] || { status: 404, body: '' };
    const status = entry.status || 200;
    return { url, status, ok: status >= 200 && status < 300, text: async () => entry.body || '' } as any;
  });
}

describe('update security helpers', () => {
  let directory: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-update-helpers-')); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it('loads a pinned Ed25519 key from the environment, a file or the shipped default, and nothing otherwise', () => {
    expect(loadUpdatePublicKey({}, directory)).toBeNull();
    expect(loadUpdatePublicKey({ UPDATE_PUBLIC_KEY: publicPem }, directory)?.source).toBe('UPDATE_PUBLIC_KEY');
    const raw = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
    expect(loadUpdatePublicKey({ UPDATE_PUBLIC_KEY: raw }, directory)?.key.asymmetricKeyType).toBe('ed25519');
    fs.writeFileSync(path.join(directory, 'key.pem'), publicPem);
    expect(loadUpdatePublicKey({ UPDATE_PUBLIC_KEY_FILE: 'key.pem' }, directory)?.source).toBe('UPDATE_PUBLIC_KEY_FILE');
    fs.mkdirSync(path.join(directory, 'scripts', 'release-keys'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'scripts', 'release-keys', 'update-public-key.pem'), publicPem);
    expect(loadUpdatePublicKey({}, directory)?.source).toBe('scripts/release-keys/update-public-key.pem');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => loadUpdatePublicKey({ UPDATE_PUBLIC_KEY: rsa }, directory)).toThrow(/Ed25519/);
    expect(() => loadUpdatePublicKey({ UPDATE_PUBLIC_KEY: 'not a key' }, directory)).toThrow(/could not be parsed/);
  });

  it('verifies a detached signature over the exact manifest bytes', () => {
    const text = manifestText();
    expect(verifyManifestSignature(text, sign(text), keys.publicKey)).toBe(true);
    expect(verifyManifestSignature(`${text} `, sign(text), keys.publicKey)).toBe(false);
    expect(verifyManifestSignature(text, sign(text, otherKeys.privateKey), keys.publicKey)).toBe(false);
    expect(verifyManifestSignature(text, 'garbage!', keys.publicKey)).toBe(false);
    expect(verifyManifestSignature(text, '', keys.publicKey)).toBe(false);
  });

  it('pins artifact hosts to the manifest host plus configured extras', () => {
    const hosts = allowedArtifactHosts(MANIFEST_URL, { UPDATE_ARTIFACT_HOSTS: 'cdn.example.test' });
    expect(hosts).toEqual(['updates.example.test', 'cdn.example.test']);
    expect(isAllowedArtifactUrl('https://updates.example.test/a.tar.gz', hosts)).toBe(true);
    expect(isAllowedArtifactUrl('https://cdn.example.test/a.tar.gz', hosts)).toBe(true);
    expect(isAllowedArtifactUrl('https://evil.example.test/a.tar.gz', hosts)).toBe(false);
    expect(isAllowedArtifactUrl('http://updates.example.test/a.tar.gz', hosts)).toBe(false);
    expect(isAllowedArtifactUrl('https://user:pw@updates.example.test/a.tar.gz', hosts)).toBe(false);
  });

  it('passes only process and network basics to the update script', () => {
    const env = minimalUpdateEnvironment({ PATH: '/bin', Path: 'C:\\bin', HOME: '/home/a', PM2_HOME: '/pm2', HTTPS_PROXY: 'http://proxy', APP_ENCRYPTION_KEY: 'secret', APP_ENCRYPTION_KEYS: 'secret', SMTP_PASSWORD: 'secret', DATABASE_URL: 'x', NODE_OPTIONS: '--require evil.js' });
    expect(env).toEqual({ PATH: '/bin', Path: 'C:\\bin', HOME: '/home/a', PM2_HOME: '/pm2', HTTPS_PROXY: 'http://proxy' });
  });

  it('allows one update at a time and replaces stale locks', () => {
    const file = path.join(directory, 'update.lock');
    expect(acquireUpdateLock(file, '1.0.0')).toBe(true);
    expect(updateLockHeld(file)).toBe(true);
    expect(acquireUpdateLock(file, '1.0.1')).toBe(false);
    expect(acquireUpdateLock(file, '1.0.1', Date.now() + UPDATE_LOCK_STALE_MS + 1000)).toBe(true);
    // An owner process that has exited makes the lock stale after the grace period, not before.
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 7, host: os.hostname(), targetVersion: '1.0.0', startedAt: new Date().toISOString() }));
    expect(isUpdateLockStale(JSON.parse(fs.readFileSync(file, 'utf8')), file)).toBe(false);
    expect(isUpdateLockStale(JSON.parse(fs.readFileSync(file, 'utf8')), file, Date.now() + 6 * 60 * 1000)).toBe(true);
    releaseUpdateLock(file);
    expect(updateLockHeld(file)).toBe(false);
  });
});

describe('SystemService signed updates', () => {
  let directory: string; let store: DatabaseService; let system: SystemService; const saved: Record<string, string | undefined> = {};
  const envNames = ['DATA_DIR', 'APP_ENCRYPTION_KEY', 'UPDATE_PUBLIC_KEY', 'UPDATE_PUBLIC_KEY_FILE', 'UPDATE_MANIFEST_URL', 'UPDATE_SIGNATURE_URL', 'UPDATE_ARTIFACT_HOSTS', 'UPDATE_PM2_APP'];
  const originalFetch = global.fetch;
  beforeEach(async () => {
    for (const name of envNames) saved[name] = process.env[name];
    for (const name of envNames) delete process.env[name];
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-update-'));
    process.env.DATA_DIR = directory; process.env.UPDATE_MANIFEST_URL = MANIFEST_URL; process.env.UPDATE_PUBLIC_KEY = publicPem;
    store = new DatabaseService(); await store.onModuleInit();
    system = new SystemService(store, { publish: jest.fn() } as any);
    (spawn as jest.Mock).mockReset();
  });
  afterEach(() => {
    store.onModuleDestroy();
    global.fetch = originalFetch;
    for (const name of envNames) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    fs.rmSync(directory, { recursive: true, force: true });
    jest.restoreAllMocks(); jest.useRealTimers();
  });
  const status = () => JSON.parse(fs.readFileSync(path.join(directory, 'update-status.json'), 'utf8'));

  it('refuses to check or install when no signing key is configured', async () => {
    delete process.env.UPDATE_PUBLIC_KEY;
    jest.spyOn(process, 'cwd').mockReturnValue(directory);
    global.fetch = respond({}) as any;
    await expect(system.checkForUpdate()).rejects.toThrow(/no update signing public key is configured/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(system.updateInfo()).toMatchObject({ signingKeyConfigured: false, updateAvailable: false });
  });

  it('accepts a manifest with a valid detached signature', async () => {
    const text = manifestText();
    global.fetch = respond({ [MANIFEST_URL]: { body: text }, [`${MANIFEST_URL}.sig`]: { body: `${sign(text)}\n` } }) as any;
    const info = await system.checkForUpdate();
    expect(info).toMatchObject({ latestVersion: '99.0.0', updateAvailable: true, signingKeyConfigured: true });
    expect(status().manifestText).toBe(text);
  });

  it('rejects a manifest whose signature is missing or made with another key', async () => {
    const text = manifestText();
    global.fetch = respond({ [MANIFEST_URL]: { body: text } }) as any;
    await expect(system.checkForUpdate()).rejects.toThrow(BadRequestException);
    expect(status()).toMatchObject({ state: 'failed' });
    global.fetch = respond({ [MANIFEST_URL]: { body: text }, [`${MANIFEST_URL}.sig`]: { body: sign(text, otherKeys.privateKey) } }) as any;
    await expect(system.checkForUpdate()).rejects.toThrow(/signature/i);
    expect(system.updateInfo().updateAvailable).toBe(false);
  });

  it('rejects artifacts outside the pinned host unless the operator allows the host', async () => {
    const text = manifestText('https://evil.example.test/VaultBack.tar.gz');
    global.fetch = respond({ [MANIFEST_URL]: { body: text }, [`${MANIFEST_URL}.sig`]: { body: sign(text) } }) as any;
    await expect(system.checkForUpdate()).rejects.toThrow(/host/);
    process.env.UPDATE_ARTIFACT_HOSTS = 'evil.example.test';
    await expect(system.checkForUpdate()).resolves.toMatchObject({ updateAvailable: true });
  });

  it('starts the updater with a lock and a minimal environment, and refuses a second update', async () => {
    const text = manifestText();
    global.fetch = respond({ [MANIFEST_URL]: { body: text }, [`${MANIFEST_URL}.sig`]: { body: sign(text) } }) as any;
    await system.checkForUpdate();
    jest.useFakeTimers(); jest.spyOn(process, 'kill').mockImplementation(() => true);
    (spawn as jest.Mock).mockReturnValue({ once: jest.fn(), unref: jest.fn() });
    process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
    expect(system.startUpdate('admin')).toMatchObject({ ok: true, targetVersion: '99.0.0' });
    const [, args, options] = (spawn as jest.Mock).mock.calls[0];
    expect(options.env.APP_ENCRYPTION_KEY).toBeUndefined();
    expect(options.env.UPDATE_PUBLIC_KEY).toBeUndefined();
    expect(Object.keys(options.env).some(name => name.toUpperCase() === 'PATH')).toBe(true);
    const lockFile = path.join(directory, 'update.lock');
    expect(args).toEqual(expect.arrayContaining(['--lock-file', lockFile, '--url', 'https://updates.example.test/vaultback/VaultBack-99.0.0.tar.gz']));
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf8'))).toMatchObject({ targetVersion: '99.0.0' });
    expect(() => system.startUpdate('admin')).toThrow(ConflictException);
    expect(spawn).toHaveBeenCalledTimes(1);
    // A check while the update runs leaves the updater's status alone.
    await expect(system.checkForUpdate()).resolves.toMatchObject({ updateInProgress: true });
  });

  it('re-verifies the saved manifest before installing', async () => {
    const text = manifestText();
    global.fetch = respond({ [MANIFEST_URL]: { body: text }, [`${MANIFEST_URL}.sig`]: { body: sign(text) } }) as any;
    await system.checkForUpdate();
    const file = path.join(directory, 'update-status.json');
    const tampered = { ...status(), manifestText: text.replace('updates.example.test/vaultback/VaultBack', 'updates.example.test/vaultback/Evil') };
    fs.writeFileSync(file, JSON.stringify(tampered));
    expect(() => system.startUpdate('admin')).toThrow(/signature/i);
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(directory, 'update.lock'))).toBe(false);
  });

  it('requires CSRF for the update check', async () => {
    const auth = { requireAdmin: jest.fn(() => ({ user_id: 'admin' })) };
    jest.spyOn(system, 'checkForUpdate').mockResolvedValue({} as any);
    await new SystemController(system, auth as any).checkUpdate({} as any);
    expect(auth.requireAdmin).toHaveBeenCalledWith(expect.anything(), true);
  });
});
