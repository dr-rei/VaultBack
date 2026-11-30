import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// A small fake DOM: enough element tree, attribute selectors, events and focus to exercise
// public/dialogs.js without a browser. The Playwright smoke test covers the real browser.
type Listener = (event: any) => void;
class FakeElement {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  classes = new Set<string>();
  disabled = false;
  hiddenFromLayout = false;
  value = '';
  constructor(public doc: FakeDocument, public tag: string, attrs: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(attrs)) this.setAttribute(key, value);
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value: string) { this.setAttribute('id', value); }
  get isConnected(): boolean { let node: FakeElement | null = this; while (node) { if (node === this.doc.body) return true; node = node.parent; } return false; }
  get classList() {
    const classes = this.classes;
    return { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), contains: (name: string) => classes.has(name) };
  }
  setAttribute(name: string, value: string) { if (name === 'class') value.split(/\s+/).filter(Boolean).forEach(c => this.classes.add(c)); else this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.has(name) ? this.attributes.get(name)! : null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  append(...nodes: FakeElement[]) { for (const node of nodes) { node.parent = this; this.children.push(node); } return this; }
  remove() { if (!this.parent) return; this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
  contains(node: any): boolean { let current = node; while (current) { if (current === this) return true; current = current.parent; } return false; }
  descendants(): FakeElement[] { return this.children.flatMap(child => [child, ...child.descendants()]); }
  getClientRects() { let node: FakeElement | null = this; while (node) { if (node.hiddenFromLayout || node.classes.has('hidden')) return []; node = node.parent; } return [{}]; }
  matches(selector: string) { return selector.split(',').some(part => matchesCompound(this, part.trim())); }
  querySelectorAll(selector: string) { return this.descendants().filter(el => el.matches(selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
  focus() { this.doc.activeElement = this; }
  addEventListener(type: string, listener: Listener) { this.listeners.set(type, [...(this.listeners.get(type) || []), listener]); }
  removeEventListener(type: string, listener: Listener) { this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item !== listener)); }
  dispatch(type: string, init: Record<string, any> = {}) {
    const event = { type, target: this, isTrusted: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...init };
    const path: FakeElement[] = []; let node: FakeElement | null = this; while (node) { path.unshift(node); node = node.parent; }
    for (const el of [...path].reverse()) (el.listeners.get(type) || []).forEach(listener => listener(event));
    return event;
  }
}
function matchesCompound(el: FakeElement, selector: string): boolean {
  let rest = selector;
  const tag = /^[a-z][a-z0-9]*/i.exec(rest);
  if (tag) { if (el.tag !== tag[0].toLowerCase()) return false; rest = rest.slice(tag[0].length); }
  const token = /^(?::not\(([^)]*\)?)\)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|:disabled)/;
  while (rest) {
    const match = token.exec(rest);
    if (!match) throw new Error(`Unsupported selector: ${selector}`);
    rest = rest.slice(match[0].length);
    if (match[1] !== undefined) { if (match[1] === ':disabled' ? el.disabled : matchesCompound(el, match[1])) return false; }
    else if (match[2]) { if (!el.classes.has(match[2])) return false; }
    else if (match[3]) { const value = el.getAttribute(match[3]); if (value === null || (match[4] !== undefined && value !== match[4])) return false; }
    else if (match[0] === ':disabled' && !el.disabled) return false;
  }
  return true;
}
class FakeDocument {
  body: FakeElement;
  activeElement: any = null;
  listeners: Listener[] = [];
  constructor() { this.body = new FakeElement(this, 'body'); this.activeElement = this.body; }
  createElement(tag: string, attrs: Record<string, string> = {}) { return new FakeElement(this, tag, attrs); }
  querySelector(selector: string) { return this.body.querySelector(selector); }
  getElementById(id: string) { return this.body.querySelector(`[id="${id}"]`); }
  addEventListener(type: string, listener: Listener) { if (type === 'keydown') this.listeners.push(listener); }
  key(key: string, init: Record<string, any> = {}) {
    const event = { key, shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation: jest.fn(), ...init };
    this.listeners.forEach(listener => listener(event));
    return event;
  }
}

function setup(appDialog: any = jest.fn()) {
  const document = new FakeDocument();
  const context: any = vm.createContext({ document, appDialog });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/dialogs.js'), 'utf8'), context);
  const main = document.createElement('main', { id: 'main-content', tabindex: '-1' });
  const opener = document.createElement('button', { 'data-action': 'openRestoreModal', 'data-arg': 'run-1' });
  main.append(opener);
  document.body.append(main);
  const dialog = (id: string, fields = true) => {
    const element = document.createElement('section', { id });
    const close = document.createElement('button', { class: 'modal-close' });
    const heading = document.createElement('h3');
    const input = document.createElement('input', { name: 'name' });
    const search = document.createElement('input', { type: 'search' });
    const save = document.createElement('button');
    element.append(close, heading, ...(fields ? [input, search] : []), save);
    document.body.append(element);
    return { element, close, heading, input, search, save };
  };
  return { document, context, main, opener, dialog };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('shared dialog manager', () => {
  it('sets the dialog role, modal state and label, then focuses the first field', () => {
    const { document, context, opener, dialog } = setup();
    opener.focus();
    const form = dialog('job-form');
    context.openDialog(form.element, { onDismiss: jest.fn() });
    expect(form.element.getAttribute('role')).toBe('dialog');
    expect(form.element.getAttribute('aria-modal')).toBe('true');
    expect(form.element.getAttribute('aria-labelledby')).toBe('job-form-title');
    expect(form.heading.id).toBe('job-form-title');
    expect(document.activeElement).toBe(form.input);
    expect(document.body.classList.contains('modal-open')).toBe(true);
  });

  it('closes on Escape and returns focus to the opener', () => {
    const { document, context, opener, dialog } = setup();
    opener.focus();
    const confirm = dialog('confirm', false);
    const onDismiss = jest.fn(() => { confirm.element.remove(); context.releaseDialog(confirm.element); });
    context.openDialog(confirm.element, { role: 'alertdialog', initialFocus: confirm.save, onDismiss });
    expect(confirm.element.getAttribute('role')).toBe('alertdialog');
    expect(document.activeElement).toBe(confirm.save);
    const event = document.key('Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledWith('escape');
    expect(document.activeElement).toBe(opener);
    expect(document.body.classList.contains('modal-open')).toBe(false);
  });

  it('traps Tab and Shift+Tab inside the top dialog', () => {
    const { document, context, dialog } = setup();
    const form = dialog('storage-form');
    context.openDialog(form.element, { onDismiss: jest.fn() });
    form.save.focus();
    expect(document.key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(form.close);
    expect(document.key('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(form.save);
    form.input.focus();
    expect(document.key('Tab').defaultPrevented).toBe(false);
  });

  it('returns focus to the re-rendered opener when the original was replaced', () => {
    const { document, context, main, opener, dialog } = setup();
    opener.focus();
    const restore = dialog('restore-modal');
    context.openDialog(restore.element, { onDismiss: jest.fn(), initialFocus: '.modal-close' });
    expect(document.activeElement).toBe(restore.close);
    // loadAll() re-renders the history table while the dialog is open.
    opener.remove();
    const rerendered = document.createElement('button', { 'data-action': 'openRestoreModal', 'data-arg': 'run-1' });
    main.append(rerendered);
    restore.element.remove();
    context.releaseDialog(restore.element);
    expect(document.activeElement).toBe(rerendered);
  });

  it('falls back to the main content when the opener is gone for good', () => {
    const { document, context, main, opener, dialog } = setup();
    opener.focus();
    const restore = dialog('restore-modal');
    context.openDialog(restore.element, { onDismiss: jest.fn() });
    opener.remove();
    restore.element.remove();
    context.releaseDialog(restore.element);
    expect(document.activeElement).toBe(main);
  });

  it('asks before discarding a changed form and keeps it open when the user keeps editing', async () => {
    const appDialog = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { context, dialog } = setup(appDialog);
    const form = dialog('connection-form');
    const onDismiss = jest.fn();
    context.openDialog(form.element, { onDismiss, guardUnsaved: true });
    form.search.dispatch('input');
    expect(context.isDialogDirty(form.element)).toBe(false);
    await context.requestDialogClose(form.element, 'escape');
    expect(appDialog).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledTimes(1);

    onDismiss.mockClear();
    form.input.dispatch('input');
    expect(context.isDialogDirty(form.element)).toBe(true);
    expect(await context.requestDialogClose(form.element, 'escape')).toBe(false);
    expect(appDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Discard unsaved changes?', confirmText: 'Discard changes', cancelText: 'Keep editing' }));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(await context.requestDialogClose(form.element, 'cancel')).toBe(true);
    expect(onDismiss).toHaveBeenCalledWith('cancel');
  });

  it('does not treat programmatic value changes as unsaved input', () => {
    const { context, dialog } = setup();
    const form = dialog('job-form');
    context.openDialog(form.element, { onDismiss: jest.fn(), guardUnsaved: true });
    form.input.dispatch('change', { isTrusted: false });
    expect(context.isDialogDirty(form.element)).toBe(false);
  });

  it('dismisses on a backdrop click but not on a drag that started inside the dialog', async () => {
    const { context, dialog } = setup();
    const form = dialog('pitr-config-modal');
    const onDismiss = jest.fn();
    context.openDialog(form.element, { onDismiss });
    form.input.dispatch('pointerdown');
    form.element.dispatch('click');
    await flush();
    expect(onDismiss).not.toHaveBeenCalled();
    form.element.dispatch('pointerdown');
    form.element.dispatch('click');
    await flush();
    expect(onDismiss).toHaveBeenCalledWith('backdrop');
  });

  it('closes only the top dialog of a stack and keeps the body locked until the last one closes', () => {
    const { document, context, opener, dialog } = setup();
    opener.focus();
    const form = dialog('job-form');
    const closeForm = jest.fn(() => { form.element.remove(); context.releaseDialog(form.element); });
    context.openDialog(form.element, { onDismiss: closeForm });
    const confirm = dialog('confirm', false);
    const closeConfirm = jest.fn(() => { confirm.element.remove(); context.releaseDialog(confirm.element); });
    context.openDialog(confirm.element, { onDismiss: closeConfirm, role: 'alertdialog' });
    expect(context.openDialogCount()).toBe(2);
    document.key('Escape');
    expect(closeConfirm).toHaveBeenCalled();
    expect(closeForm).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(form.input);
    expect(document.body.classList.contains('modal-open')).toBe(true);
    document.key('Escape');
    expect(closeForm).toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    expect(document.body.classList.contains('modal-open')).toBe(false);
  });

  it('drops dialogs that were removed without being released', () => {
    const { context, dialog } = setup();
    const form = dialog('recovery-plan-modal');
    context.openDialog(form.element, { onDismiss: jest.fn() });
    form.element.remove();
    expect(context.openDialogCount()).toBe(0);
  });
});

describe('restore-test plan dialog', () => {
  function planFixture(jobs: any[], recoveryConnections: any[]) {
    const root = { insertAdjacentHTML: jest.fn() };
    const toast = jest.fn();
    const openDialog = jest.fn();
    const context: any = vm.createContext({ state: { role: 'admin', jobs, recoveryConnections }, esc: String, toast, openDialog, releaseDialog: jest.fn(), $: (selector: string) => selector === '#modal-root' ? root : { remove: jest.fn(), onclick: null } });
    const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
    vm.runInContext(app.slice(app.indexOf('function closeRecoveryModal('), app.indexOf('async function runRecoveryTest(')), context);
    context.openRecoveryPlanModal();
    return { root, toast, openDialog };
  }

  it('says "Create a backup schedule first" up front when no schedule exists', () => {
    const { root, toast, openDialog } = planFixture([], []);
    const html = root.insertAdjacentHTML.mock.calls[0][1];
    expect(html).toContain('Create a backup schedule first');
    expect(html).toContain('data-action="closeRecoveryModalAndView" data-arg="jobs"');
    expect(html).not.toContain('id="save-recovery-plan"');
    expect(openDialog).toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('opens the plan form with an unsaved-change guard when schedules and a recovery server exist', () => {
    const { root, openDialog } = planFixture([{ id: 'job', name: 'Nightly' }], [{ id: 'rc', name: 'DR', host: 'dr' }]);
    expect(root.insertAdjacentHTML.mock.calls[0][1]).toContain('id="save-recovery-plan"');
    expect(openDialog.mock.calls[0][1]).toMatchObject({ guardUnsaved: true });
  });
});
