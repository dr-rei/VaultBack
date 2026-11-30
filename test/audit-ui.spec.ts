export {};
const { auditIntegritySummary, auditExportUrl } = require('../public/settings.js') as {
  auditIntegritySummary: (report: unknown) => { tone: string; label: string; detail: string };
  auditExportUrl: (format: string, from?: string, to?: string) => string;
};

describe('audit log UI helpers', () => {
  it('labels integrity only from the server report', () => {
    expect(auditIntegritySummary(null)).toMatchObject({ tone: 'neutral', label: 'Integrity not checked' });
    expect(auditIntegritySummary({ status: 'intact', chainedRows: 3, preChainRows: 0 })).toMatchObject({ tone: 'positive', label: 'Chain intact' });
    expect(auditIntegritySummary({ status: 'intact', chainedRows: 3, preChainRows: 2 }).detail).toContain('2 older events');
    const broken = auditIntegritySummary({ status: 'broken', firstBroken: { sequence: 7, action: 'user.delete', reason: 'hash_mismatch', message: 'The row content does not match its hash' } });
    expect(broken).toMatchObject({ tone: 'danger', label: 'Chain broken' });
    expect(broken.detail).toContain('event #7 (user.delete)');
  });

  it('builds export URLs with optional dates and a known format', () => {
    expect(auditExportUrl('csv')).toBe('/api/settings/audit/export?format=csv');
    expect(auditExportUrl('json', '2026-01-01', '2026-01-31')).toBe('/api/settings/audit/export?format=json&from=2026-01-01&to=2026-01-31');
    expect(auditExportUrl('xml')).toBe('/api/settings/audit/export?format=json');
  });
});
