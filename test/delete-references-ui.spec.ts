import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
const line = (prefix: string) => { const start = app.indexOf(prefix); expect(start).toBeGreaterThanOrEqual(0); return app.slice(start, app.indexOf('\n', start)); };

function setup(references: any, dialogAnswer: unknown = true) {
  const api = jest.fn(async (url: string, options?: any) => (options?.method === 'DELETE' ? { ok: true, archived: Boolean(options.body) } : references));
  const appDialog = jest.fn(async () => dialogAnswer);
  const confirmAction = jest.fn(async () => true);
  const context = vm.createContext({
    api, appDialog, confirmAction, toast: jest.fn(), loadAll: jest.fn(async () => {}),
    withButtonBusy: async (_button: unknown, task: () => Promise<unknown>) => task(),
    document: { querySelector: () => ({}) }, encodeURIComponent, JSON
  });
  for (const prefix of ['const REFERENCE_LABELS=', 'function referenceSummary(', 'const DELETE_TARGETS=', 'async function deleteWithReferences(', 'async function deleteJob(', 'async function deleteStorage(', 'async function deleteConnection(']) vm.runInContext(line(prefix), context);
  return { context, api, appDialog, confirmAction };
}

describe('delete flows show reference counts', () => {
  it('stops at a dialog listing the blocking references', async () => {
    const { context, api, appDialog } = setup({ name: 'Off-site', blocking: { schedules: 2, pitrSources: 1 }, history: { runs: 4 } });
    await vm.runInContext("deleteStorage('s1')", context);
    expect(appDialog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('2 schedules, 1 enabled PITR source'), showCancel: false }));
    expect(api.mock.calls.some(call => call[1]?.method === 'DELETE')).toBe(false);
  });

  it('asks for the typed name and archives when run history exists', async () => {
    const { context, api, appDialog } = setup({ name: 'Nightly', blocking: {}, history: { runs: 3 } }, 'Nightly');
    await vm.runInContext("deleteJob('j1')", context);
    expect(appDialog).toHaveBeenCalledWith(expect.objectContaining({ requireText: 'Nightly', message: expect.stringContaining('3 backup runs') }));
    expect(api).toHaveBeenCalledWith('/api/jobs/j1', { method: 'DELETE', body: JSON.stringify({ mode: 'archive', confirmName: 'Nightly' }) });
  });

  it('does not delete when the typed-name dialog is cancelled', async () => {
    const { context, api } = setup({ name: 'Nightly', blocking: {}, history: { runs: 1 } }, false);
    await vm.runInContext("deleteConnection('c1')", context);
    expect(api.mock.calls.some(call => call[1]?.method === 'DELETE')).toBe(false);
  });

  it('deletes an unreferenced item after a plain confirmation', async () => {
    const { context, api, confirmAction } = setup({ name: 'Spare', blocking: {}, history: {} });
    await vm.runInContext("deleteConnection('c1')", context);
    expect(confirmAction).toHaveBeenCalled();
    expect(api).toHaveBeenCalledWith('/api/connections/c1', { method: 'DELETE' });
  });
});
