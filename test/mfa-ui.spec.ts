export {};
const { settingsSectionFromUrl, settingsPanelGroups, mfaPrompt } = require('../public/settings.js') as {
  settingsSectionFromUrl: (search: string, role: string) => string;
  settingsPanelGroups: Record<string, string>;
  mfaPrompt: (me: { role?: string; mfaEnabled?: boolean; mfaRequired?: boolean; mfaEnrolmentRequired?: boolean }) => { level: string; title: string; message: string } | null;
};

describe('two-factor UI helpers', () => {
  it('offers the Security section to every role and holds the two-factor panel', () => {
    for (const role of ['admin', 'operator', 'viewer']) expect(settingsSectionFromUrl('?section=security', role)).toBe('security');
    expect(settingsPanelGroups['mfa-panel']).toBe('security');
  });

  it('prompts administrators without two-factor authentication and blocks them when it is required', () => {
    expect(mfaPrompt({ role: 'admin', mfaEnabled: false })).toMatchObject({ level: 'warning', title: expect.stringContaining('two-factor') });
    expect(mfaPrompt({ role: 'admin', mfaEnabled: false, mfaRequired: true, mfaEnrolmentRequired: true })).toMatchObject({ level: 'required' });
    expect(mfaPrompt({ role: 'admin', mfaEnabled: true })).toBeNull();
    expect(mfaPrompt({ role: 'operator', mfaEnabled: false })).toBeNull();
    expect(mfaPrompt({ role: 'viewer', mfaEnabled: false })).toBeNull();
  });
});
