import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/auth/auth.service';

jest.setTimeout(120000);

describe('reset-admin script', () => {
  let directory: string; let previous: string | undefined;
  beforeEach(() => { previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-reset-admin-')); process.env.DATA_DIR = directory; });
  afterEach(() => { if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  it('clears a login lockout and revokes the administrator API tokens', async () => {
    let store = new DatabaseService(); await store.onModuleInit();
    let auth = new AuthService(store);
    await auth.setup('owner', 'owner-password-123');
    const ownerId = (store.db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as any).id as string;
    const token = await auth.createApiToken(ownerId, { name: 'ci', scope: 'admin', expiresInDays: 30, password: 'owner-password-123' });
    // Someone guessing the password locks the account.
    for (let attempt = 0; attempt < AuthService.LOCKOUT_THRESHOLD; attempt++) await expect(auth.login('owner', 'wrong-password-123')).rejects.toThrow();
    expect((store.db.prepare('SELECT locked_until FROM users WHERE id = ?').get(ownerId) as any).locked_until).toBeTruthy();
    store.onModuleDestroy();

    const result = spawnSync(process.execPath, [path.join(process.cwd(), 'scripts', 'reset-admin.mjs'), '--force'], { cwd: process.cwd(), env: { ...process.env, DATA_DIR: directory, RESET_ADMIN_USERNAME: 'owner', RESET_ADMIN_PASSWORD: 'new-owner-password-1' }, encoding: 'utf8' });
    expect(result.status).toBe(0);

    store = new DatabaseService(); await store.onModuleInit(); auth = new AuthService(store);
    try {
      await expect(auth.login('owner', 'new-owner-password-1')).resolves.toMatchObject({ id: expect.any(String) });
      expect(auth.getSession({ cookies: {}, headers: { authorization: `Bearer ${token.token}` }, method: 'GET', ip: '127.0.0.1' } as any)).toBeNull();
    } finally { store.onModuleDestroy(); }
  });
});
