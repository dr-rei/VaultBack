import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
const operations = fs.readFileSync(path.join(__dirname, '../public/operations.js'), 'utf8');

function renderRunsHtml(role: string) {
  const table = { innerHTML: '' };
  const section = { querySelector: () => null };
  const context = vm.createContext({
    state: { role, pageData: { runs: [{ id: 'run-1', jobName: 'Nightly', status: 'success', filename: 'dump.sql.gz', verificationStatus: 'passed' }] } },
    $: (selector: string) => (selector === '#view-runs' ? section : table),
    esc: String, fmtDate: String, fmtBytes: String, collectionControls: () => {}, renderCollectionPagination: () => {}
  });
  const start = app.indexOf('function renderRuns() {');
  vm.runInContext(app.slice(start, app.indexOf('\n', start)), context);
  vm.runInContext('renderRuns()', context);
  return table.innerHTML;
}

function executionDetailHtml(role: string) {
  const root = { innerHTML: '', classList: { add: jest.fn(), remove: jest.fn() }, focus: jest.fn(), setAttribute: jest.fn(), removeAttribute: jest.fn(), querySelectorAll: () => [], contains: () => false };
  const context = vm.createContext({ URLSearchParams, api: jest.fn(), appDialog: jest.fn(), document: { getElementById: () => root, querySelectorAll: () => [], activeElement: null }, state: { role, jobs: [], connections: [], storage: [], pageData: { runs: [] } }, esc: String, toast: jest.fn(), setView: jest.fn(), fmtDate: String });
  vm.runInContext(operations, context);
  vm.runInContext("executionUi.detail={id:'e1',jobId:'j',status:'success',pairs:[{id:'p',status:'success',required:true,connectionId:'c',storageTargetId:'s',attempts:[{attemptNumber:1,status:'success',runId:'run-1'}]}]};renderExecutionDetail();", context);
  return root.innerHTML;
}

describe('viewer download controls', () => {
  it('hides the run Download control from viewers but keeps it for operators', () => {
    expect(renderRunsHtml('viewer')).not.toContain('/download');
    expect(renderRunsHtml('viewer')).toContain('Report');
    expect(renderRunsHtml('operator')).toContain('/api/runs/run-1/download');
  });

  it('hides the artifact download in execution detail from viewers', () => {
    expect(executionDetailHtml('viewer')).not.toContain('/download');
    expect(executionDetailHtml('viewer')).toContain('Verification report');
    expect(executionDetailHtml('admin')).toContain('/api/runs/run-1/download');
  });
});
