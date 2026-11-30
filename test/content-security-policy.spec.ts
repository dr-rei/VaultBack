import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { contentSecurityPolicyHeader, CONTENT_SECURITY_POLICY_DIRECTIVES, helmetContentSecurityPolicy } from '../src/common/content-security-policy';

const publicRoot = path.join(__dirname, '../public');
const frontendFiles = fs.readdirSync(publicRoot).filter(name => /\.(?:js|html)$/.test(name));
const read = (name: string) => fs.readFileSync(path.join(publicRoot, name), 'utf8').replace(/\r\n/g, '\n');
const app = read('app.js');

describe('Content-Security-Policy', () => {
  it('allows scripts from this origin only, with no inline script, eval or plugins', () => {
    const header = contentSecurityPolicyHeader();
    expect(header).toContain("script-src 'self'");
    expect(header).toContain("script-src-attr 'none'");
    expect(header).toContain("object-src 'none'");
    expect(header).toContain("frame-ancestors 'none'");
    expect(header).toContain("base-uri 'self'");
    expect(CONTENT_SECURITY_POLICY_DIRECTIVES['script-src']).toEqual(["'self'"]);
    expect(header).not.toMatch(/script-src[^;]*'unsafe-(?:inline|eval)'/);
    expect(header).not.toContain('upgrade-insecure-requests');
    expect(helmetContentSecurityPolicy()).toMatchObject({ useDefaults: false });
  });

  it('is enabled in main.ts', () => {
    const main = fs.readFileSync(path.join(__dirname, '../src/main.ts'), 'utf8');
    expect(main).toContain('contentSecurityPolicy: helmetContentSecurityPolicy()');
    expect(main).not.toContain('contentSecurityPolicy: false');
  });

  it.each(frontendFiles)('%s has no inline event handler attributes or javascript: URLs', name => {
    const source = read(name);
    expect(source.match(/\bon[a-z]+\s*=\s*(?:["'`]|\\["'])/g) || []).toEqual([]);
    expect(source).not.toMatch(/javascript:/i);
  });

  it('index.html loads every script from a file', () => {
    const html = read('index.html');
    const scripts = html.match(/<script\b[^>]*>/g) || [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toMatch(/\ssrc="\/[^"]+\.js"/);
  });

  it('every data-action used in markup has a delegated handler', () => {
    const start = app.indexOf('const UI_ACTIONS = {');
    expect(start).toBeGreaterThan(-1);
    const block = app.slice(start, app.indexOf('\n};', start));
    const used = new Set<string>();
    for (const name of frontendFiles) for (const match of read(name).matchAll(/data-action="([A-Za-z]+)"/g)) used.add(match[1]);
    expect(used.size).toBeGreaterThan(20);
    for (const action of used) expect(block).toMatch(new RegExp(`\\b${action}:`));
  });

  it('dispatches clicks and blocks submits for markup built as strings', () => {
    const start = app.indexOf('const UI_ACTIONS = {');
    const end = app.indexOf('// End of delegated UI actions.', start);
    expect(end).toBeGreaterThan(start);
    const listeners: Record<string, (event: any) => void> = {};
    const calls: unknown[][] = [];
    const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
    const context = vm.createContext({
      document: { addEventListener: (type: string, listener: any) => { listeners[type] = listener; } },
      setView: record('setView'), closeSetupWizard: record('closeSetupWizard'), deleteUser: record('deleteUser'), testStorage: record('testStorage'), changeAuditPage: record('changeAuditPage'), openPitrCaptureModal: record('openPitrCaptureModal')
    });
    vm.runInContext(app.slice(start, end), context);
    const element = (dataset: Record<string, string>) => ({ dataset, disabled: false });
    const click = (el: any) => { const event = { target: { closest: () => el }, preventDefault: jest.fn() }; listeners.click(event); return event; };
    click(element({ action: 'setView', arg: 'jobs' }));
    click(element({ action: 'closeSetupWizardAndView', arg: 'runs' }));
    const user = element({ action: 'deleteUser', arg: 'u%201' }); click(user);
    const storage = element({ action: 'testStorage', arg: 's1' }); click(storage);
    click(element({ action: 'changeAuditPage', arg: '-1' }));
    click(element({ action: 'openPitrCaptureModal', arg: 'c1', arg2: 'Main DB' }));
    click(element({ action: 'notARealAction' }));
    expect(calls).toEqual([['setView', 'jobs'], ['closeSetupWizard'], ['setView', 'runs'], ['deleteUser', 'u%201', user], ['testStorage', storage, 's1'], ['changeAuditPage', -1], ['openPitrCaptureModal', 'c1', 'Main DB']]);
    const submit = { target: { matches: (selector: string) => selector === 'form[data-no-submit]' }, preventDefault: jest.fn() };
    listeners.submit(submit);
    expect(submit.preventDefault).toHaveBeenCalled();
  });
});
