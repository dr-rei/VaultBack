import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/database/database.service';

describe('encryption key check', () => {
  let directory: string; let previous: string | undefined; let previousKey: string | undefined; let store: DatabaseService;
  beforeEach(async () => {
    previous = process.env.DATA_DIR; previousKey = process.env.APP_ENCRYPTION_KEY; delete process.env.APP_ENCRYPTION_KEY;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-keycheck-'));
    process.env.DATA_DIR = directory; store = new DatabaseService(); await store.onModuleInit();
  });
  afterEach(() => {
    store.onModuleDestroy();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    if (previousKey === undefined) delete process.env.APP_ENCRYPTION_KEY; else process.env.APP_ENCRYPTION_KEY = previousKey;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const reopen = async () => { store.onModuleDestroy(); store = new DatabaseService(); await store.onModuleInit(); };

  it('ignores plaintext settings rows written before encrypted ones', async () => {
    store.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?)').run('notification_event_cursor', '42');
    store.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?)').run('asset_cache', JSON.stringify({ enabled: true }));
    store.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?)').run('notifications', store.encrypt({ provider: 'discord' }));
    await reopen();
    // The notification settings plus the stored audit chain key; plaintext rows are not counted.
    expect(store.encryptionStatus()).toMatchObject({ status: 'ok', checkedRecords: 2 });
    expect(() => store.assertEncryptionHealthy()).not.toThrow();
  });

  it('still reports a key mismatch for encrypted settings', async () => {
    store.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?)').run('notification_event_cursor', '42');
    store.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?)').run('notifications', store.encrypt({ provider: 'discord' }));
    store.onModuleDestroy();
    fs.writeFileSync(path.join(directory, '.encryption-key'), 'a-different-key-value');
    store = new DatabaseService(); await store.onModuleInit();
    expect(store.encryptionStatus().status).toBe('error');
  });
});
