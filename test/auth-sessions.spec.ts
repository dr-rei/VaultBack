import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/auth/auth.service';
import { AuthController } from '../src/auth/auth.controller';

// Logins and user changes run bcrypt with cost 12, which is slow under Jest on a loaded machine.
jest.setTimeout(60000);

describe('password changes end existing sessions', () => {
  let directory: string; let previous: string | undefined; let store: DatabaseService; let auth: AuthService;
  beforeEach(async () => {
    previous = process.env.DATA_DIR;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-auth-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
    auth = new AuthService(store);
    await auth.setup('owner', 'owner-password-123');
  });
  afterEach(() => {
    store.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const sessionCount = (userId: string) => Number((store.db.prepare('SELECT COUNT(*) as count FROM sessions WHERE user_id = ?').get(userId) as any).count);

  it('revokes every session of the user whose password changed', async () => {
    const user = await auth.createUser('operator-one', 'operator-password-1', 'operator');
    await auth.login('operator-one', 'operator-password-1');
    await auth.login('operator-one', 'operator-password-1');
    expect(sessionCount(user.id)).toBe(2);
    await auth.updateUser(user.id, 'operator-one', 'replacement-password-1', 'operator');
    expect(sessionCount(user.id)).toBe(0);
    await expect(auth.login('operator-one', 'replacement-password-1')).resolves.toHaveProperty('id');
  });

  it('keeps sessions when the password is not changed', async () => {
    const user = await auth.createUser('operator-two', 'operator-password-2', 'operator');
    await auth.login('operator-two', 'operator-password-2');
    await auth.updateUser(user.id, 'operator-two', '', 'viewer');
    expect(sessionCount(user.id)).toBe(1);
  });

  it('closes the live stream of the user when the password changes through the API', async () => {
    const user = await auth.createUser('operator-three', 'operator-password-3', 'operator');
    const realtime = { disconnectUser: jest.fn(), publish: jest.fn() };
    const controller = new AuthController(auth, realtime as any);
    jest.spyOn(auth, 'requireAdmin').mockReturnValue({ user_id: 'admin' } as any);
    await controller.updateUser({} as any, user.id, { username: 'operator-three', password: 'replacement-password-3', role: 'operator' } as any);
    expect(realtime.disconnectUser).toHaveBeenCalledWith(user.id);
    realtime.disconnectUser.mockClear();
    await controller.updateUser({} as any, user.id, { username: 'operator-three', role: 'operator' } as any);
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });

  it('closes the live stream of the user when the role changes so topics are re-filtered', async () => {
    const user = await auth.createUser('operator-four', 'operator-password-4', 'operator');
    const realtime = { disconnectUser: jest.fn(), publish: jest.fn() };
    const controller = new AuthController(auth, realtime as any);
    jest.spyOn(auth, 'requireAdmin').mockReturnValue({ user_id: 'admin' } as any);
    await controller.updateUser({} as any, user.id, { username: 'operator-four', role: 'viewer' } as any);
    expect(realtime.disconnectUser).toHaveBeenCalledWith(user.id);
    realtime.disconnectUser.mockClear();
    await controller.updateUser({} as any, user.id, { username: 'operator-four-renamed', role: 'viewer' } as any);
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });

  it('verifies the current password of an account without creating a session', async () => {
    const user = await auth.createUser('admin-two', 'admin-password-123', 'admin');
    await expect(auth.verifyUserPassword(user.id, 'admin-password-123')).resolves.toBe(true);
    await expect(auth.verifyUserPassword(user.id, 'wrong-password-123')).resolves.toBe(false);
    await expect(auth.verifyUserPassword('missing-user', 'admin-password-123')).resolves.toBe(false);
    expect(sessionCount(user.id)).toBe(0);
  });
});
