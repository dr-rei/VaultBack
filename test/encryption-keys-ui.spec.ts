export {};
(globalThis as any).esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] as string));
const { settingsPanelGroups, encryptionKeysMarkup } = require('../public/settings.js') as {
  settingsPanelGroups: Record<string, string>;
  encryptionKeysMarkup: (data: any, me: { isPrimary: boolean }) => string;
};
const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'index.html'), 'utf8') as string;

const status = {
  mode: 'file', activeKid: '3f9c2a7d10b84e65', legacyKid: 'a1b2c3d4e5f60718',
  keys: [
    { kid: '3f9c2a7d10b84e65', status: 'active', source: 'file', createdAt: '2026-11-26T10:00:00.000Z', retiredAt: null, original: false, records: 5 },
    { kid: 'a1b2c3d4e5f60718', status: 'retired', source: 'legacy', createdAt: null, retiredAt: '2026-11-26T10:00:00.000Z', original: true, records: 0 }
  ],
  unknownKeyRecords: 0, legacyFormatRecords: 0, lastRotation: { at: '2026-11-26T10:00:00.000Z', by: '<admin>' },
  check: { status: 'ok', message: 'Stored encrypted configuration can be decrypted', checkedRecords: 5, checkedAt: '2026-11-26T10:00:00.000Z' }
};

describe('encryption key UI', () => {
  it('places an administrator-only key panel under Maintenance', () => {
    expect(settingsPanelGroups['encryption-keys-panel']).toBe('maintenance');
    expect(html).toMatch(/id="encryption-keys-panel"/);
    expect(html).toMatch(/class="panel admin-only-setting hidden" id="encryption-keys-panel"/);
  });

  it('lists active and retired keys with escaped values and offers rotation only to the first administrator', () => {
    const primary = encryptionKeysMarkup(status, { isPrimary: true });
    expect(primary).toContain('3f9c2a7d10b84e65');
    expect(primary).toMatch(/Retired/);
    expect(primary).toContain('&lt;admin&gt;');
    expect(primary).toContain('id="encryption-rotate-form"');
    expect(primary).toMatch(/ROTATE ENCRYPTION KEY/);
    expect(primary).toMatch(/back up/i);
    const other = encryptionKeysMarkup(status, { isPrimary: false });
    expect(other).not.toContain('id="encryption-rotate-form"');
    expect(other).toMatch(/first administrator/i);
  });

  it('explains environment-managed keys instead of generating one', () => {
    const markup = encryptionKeysMarkup({ ...status, mode: 'env' }, { isPrimary: true });
    expect(markup).toMatch(/APP_ENCRYPTION_KEYS/);
  });
});
