export {};
const { settingsPanelGroups, apiTokenStatusBadge, apiTokenCanRevoke, apiTokenScopeLabel } = require('../public/settings.js') as {
  settingsPanelGroups: Record<string, string>;
  apiTokenStatusBadge: (item: { status: string; revokedReason?: string | null }) => { label: string; tone: string };
  apiTokenCanRevoke: (item: { status: string; isOwn: boolean; ownerRole: string }, me: { role: string; isPrimary: boolean }) => boolean;
  apiTokenScopeLabel: (scope: string) => string;
};

describe('API token UI helpers', () => {
  it('places the API token panel in the Security section', () => {
    expect(settingsPanelGroups['api-tokens-panel']).toBe('security');
  });

  it('labels status and scope in plain words', () => {
    expect(apiTokenStatusBadge({ status: 'active' })).toEqual({ label: 'Active', tone: 'tag-success' });
    expect(apiTokenStatusBadge({ status: 'expired' }).label).toBe('Expired');
    expect(apiTokenStatusBadge({ status: 'revoked', revokedReason: 'password_changed' }).label).toBe('Revoked (password changed)');
    expect(apiTokenScopeLabel('operate')).toContain('Operate');
    expect(apiTokenScopeLabel('<b>')).toBe('<b>');
  });

  it('offers revoke only where the server allows it', () => {
    const own = { status: 'active', isOwn: true, ownerRole: 'operator' };
    expect(apiTokenCanRevoke(own, { role: 'operator', isPrimary: false })).toBe(true);
    expect(apiTokenCanRevoke({ ...own, status: 'revoked' }, { role: 'admin', isPrimary: true })).toBe(false);
    const operatorToken = { status: 'active', isOwn: false, ownerRole: 'operator' };
    expect(apiTokenCanRevoke(operatorToken, { role: 'admin', isPrimary: false })).toBe(true);
    expect(apiTokenCanRevoke(operatorToken, { role: 'operator', isPrimary: false })).toBe(false);
    const adminToken = { status: 'active', isOwn: false, ownerRole: 'admin' };
    expect(apiTokenCanRevoke(adminToken, { role: 'admin', isPrimary: false })).toBe(false);
    expect(apiTokenCanRevoke(adminToken, { role: 'admin', isPrimary: true })).toBe(true);
    expect(apiTokenCanRevoke({ ...operatorToken, status: 'expired' }, { role: 'admin', isPrimary: true })).toBe(true);
  });
});
