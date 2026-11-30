import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// Release D accessibility rows: toasts, honest status indicators, toggle semantics, static label
// pairs and the restart wait. app.js has no module system, so each test loads only the slice it needs.
const appJs = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const { liveConnectionStatus } = require('../public/live.js') as { liveConnectionStatus: (connection: unknown, active: number, format: (value: number) => string) => { state: string; text: string } };

function slice(start: string, end: string) {
  const from = appJs.indexOf(start);
  const to = appJs.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`app.js slice not found: ${start} … ${end}`);
  return appJs.slice(from, to);
}

function elements() {
  const map = new Map<string, any>();
  const get = (selector: string) => {
    const id = selector.replace(/^#/, '');
    if (!map.has(id)) {
      const attributes = new Map<string, string>();
      map.set(id, { id, textContent: '', innerHTML: '', className: '', title: '', dataset: {} as Record<string, string>, onclick: null,
        setAttribute: (name: string, value: string) => attributes.set(name, String(value)), getAttribute: (name: string) => attributes.get(name) ?? null,
        removeAttribute: (name: string) => attributes.delete(name), hasAttribute: (name: string) => attributes.has(name),
        classList: { values: new Set<string>(), toggle(name: string, on: boolean) { if (on) this.values.add(name); else this.values.delete(name); }, contains(name: string) { return this.values.has(name); } } });
    }
    return map.get(id);
  };
  return get;
}

describe('toast', () => {
  function fixture() {
    const $ = elements();
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const context = vm.createContext({
      $, String,
      setTimeout: (fn: () => void, ms: number) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
      clearTimeout: (timer: any) => { if (timer) timer.cleared = true; }
    });
    vm.runInContext(slice('let toastTimer = null;', 'function setButtonBusy('), context);
    return { $, timers, run: (code: string) => vm.runInContext(code, context) };
  }

  it('announces success through the status region and hides it after a delay', () => {
    const f = fixture();
    f.run("toast('Schedule saved')");
    expect(f.$('#toast-status').textContent).toBe('Schedule saved');
    expect(f.$('#toast-alert').textContent).toBe('');
    expect(f.$('#toast').className).toBe('toast show');
    expect(f.timers).toHaveLength(1);
    expect(f.timers[0].ms).toBeGreaterThanOrEqual(4000);
    f.timers[0].fn();
    expect(f.$('#toast').className).toBe('toast');
    expect(f.$('#toast-status').textContent).toBe('');
  });

  it('puts errors in the alert region and keeps them until dismissed', () => {
    const f = fixture();
    f.run("toast('Storage test failed', true)");
    expect(f.$('#toast-alert').textContent).toBe('Storage test failed');
    expect(f.$('#toast-status').textContent).toBe('');
    expect(f.$('#toast').className).toBe('toast show error');
    expect(f.timers).toHaveLength(0);
    f.$('#toast-close').onclick();
    expect(f.$('#toast').className).toBe('toast');
    expect(f.$('#toast-alert').textContent).toBe('');
  });

  it('clears the previous timer so an earlier success cannot hide a later error', () => {
    const f = fixture();
    f.run("toast('Saved')");
    f.run("toast('Then it failed', true)");
    expect(f.timers[0].cleared).toBe(true);
    expect(f.$('#toast').className).toBe('toast show error');
    expect(f.$('#toast-alert').textContent).toBe('Then it failed');
  });

  it('has a status region, an alert region and a labelled close button in the page', () => {
    expect(html).toMatch(/id="toast-status"[^>]*role="status"/);
    expect(html).toMatch(/id="toast-alert"[^>]*role="alert"/);
    expect(html).toMatch(/class="toast-close" id="toast-close" aria-label="Dismiss notification"/);
  });
});

describe('security pill', () => {
  const load = () => {
    const context = vm.createContext({ fmtDate: (value: string) => `on ${value}` });
    vm.runInContext(slice('function securityPillState(', 'function renderSecurityPill('), context);
    return (value: unknown) => vm.runInContext('securityPillState', context)(value);
  };

  it('is "not checked" without a server result or before the check ran', () => {
    const state = load();
    expect(state(null)).toMatchObject({ state: 'unchecked', title: 'Key not checked' });
    expect(state({ status: 'ok', message: 'Encryption integrity has not been checked yet', checkedRecords: 0, checkedAt: '' })).toMatchObject({ state: 'unchecked' });
  });

  it('reports a key problem and a passed check from the server', () => {
    const state = load();
    expect(state({ status: 'error', checkedAt: '2026-11-30T10:00:00Z' })).toMatchObject({ state: 'error', title: 'Key problem' });
    const ok = state({ status: 'ok', checkedRecords: 3, checkedAt: '2026-11-30T10:00:00Z' });
    expect(ok).toMatchObject({ state: 'protected', title: 'Protected workspace', detail: 'Key verified on 3 secrets' });
    expect(ok.label).toContain('2026-11-30T10:00:00Z');
  });

  it('starts as "not checked" in the static page', () => {
    expect(html).toMatch(/id="security-pill" data-state="unchecked"/);
    expect(html).not.toContain('aria-label="Workspace protected');
  });
});

describe('live update indicators', () => {
  const time = () => '14:02';

  it('labels each connection state', () => {
    expect(liveConnectionStatus(undefined, 0, time)).toEqual({ state: 'connecting', text: 'Connecting…' });
    expect(liveConnectionStatus({ status: 'live' }, 0, time)).toEqual({ state: 'live', text: 'Live updates' });
    expect(liveConnectionStatus({ status: 'live' }, 2, time)).toEqual({ state: 'live', text: '2 active · live updates' });
    expect(liveConnectionStatus({ status: 'reconnecting', since: 1 }, 2, time)).toEqual({ state: 'reconnecting', text: 'Reconnecting…' });
    expect(liveConnectionStatus({ status: 'stale', since: 1 }, 0, time)).toEqual({ state: 'stale', text: 'Stale since 14:02' });
  });

  function fixture() {
    const $ = elements();
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const state: any = { processes: [] };
    const context = vm.createContext({
      $, state, esc: String, Date, window: { VaultBackLive: { liveConnectionStatus } },
      setTimeout: (fn: () => void, ms: number) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
      clearTimeout: (timer: any) => { if (timer) timer.cleared = true; }
    });
    vm.runInContext(slice('const LIVE_STALE_AFTER_MS', 'function connectRealtime('), context);
    return { $, state, timers, run: (code: string) => vm.runInContext(code, context) };
  }

  it('shows "Reconnecting…" when the stream drops and "Stale since" after the grace period', () => {
    const f = fixture();
    f.run("setLiveConnection('live')");
    expect(f.$('#live-connection-text').textContent).toBe('Live updates');
    expect(f.$('#live-connection-chip').dataset.state).toBe('live');
    f.run("setLiveConnection('reconnecting')");
    expect(f.$('#live-connection-text').textContent).toBe('Reconnecting…');
    expect(f.$('#process-modal-status').innerHTML).toContain('Reconnecting…');
    const since = f.state.liveConnection.since;
    // EventSource reports an error on every retry; that must not restart the countdown.
    f.run("setLiveConnection('reconnecting')");
    expect(f.timers.filter(timer => !timer.cleared)).toHaveLength(1);
    f.timers[0].fn();
    expect(f.state.liveConnection).toEqual({ status: 'stale', since });
    expect(f.$('#live-connection-text').textContent).toMatch(/^Stale since /);
    expect(f.$('#process-live-status').dataset.state).toBe('stale');
    // A later retry error keeps "stale"; a reconnect clears it.
    f.run("setLiveConnection('reconnecting')");
    expect(f.state.liveConnection.status).toBe('stale');
    f.run("setLiveConnection('live')");
    expect(f.state.liveConnection).toEqual({ status: 'live', since: null });
    expect(f.$('#live-connection-text').textContent).toBe('Live updates');
  });

  it('no longer claims "Scheduler online" or "Live updates" before the stream connects', () => {
    expect(html).not.toContain('Scheduler online');
    expect(html).toMatch(/id="live-connection-chip"[^>]*data-state="connecting"/);
    expect(html).not.toMatch(/id="process-(live|modal)-status"[^>]*>[^<]*<span class="live-dot"[^>]*><\/span>\s*Live updates/);
  });
});

describe('toggle semantics', () => {
  it('keeps a fixed "Dark mode" name and reports the theme through aria-pressed', () => {
    const $ = elements();
    const documentElement = { dataset: { theme: 'dark' } };
    const context = vm.createContext({ $, document: { documentElement } });
    vm.runInContext(slice('function updateThemeButton()', 'function setTheme('), context);
    vm.runInContext('updateThemeButton()', context);
    const toggle = $('#theme-toggle');
    expect(toggle.getAttribute('aria-label')).toBe('Dark mode');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    documentElement.dataset.theme = 'light';
    vm.runInContext('updateThemeButton()', context);
    expect(toggle.getAttribute('aria-label')).toBe('Dark mode');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });

  it('names the sidebar toggle once and exposes collapse through aria-expanded', () => {
    const $ = elements();
    const shell = { classList: { contains: () => false } };
    let compact = false;
    const toggle = $('#sidebar-toggle');
    toggle.classList.toggle = jest.fn();
    toggle.querySelector = () => null;
    const context = vm.createContext({
      document: { getElementById: (id: string) => id === 'app-shell' ? shell : id === 'sidebar-toggle' ? toggle : null },
      isMobileSidebarViewport: () => false, isSidebarCompact: () => compact, String
    });
    vm.runInContext(slice('function updateSidebarControls()', 'function setSidebarCollapsed('), context);
    vm.runInContext('updateSidebarControls()', context);
    expect(toggle.getAttribute('aria-label')).toBe('Sidebar');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    compact = true;
    vm.runInContext('updateSidebarControls()', context);
    expect(toggle.getAttribute('aria-label')).toBe('Sidebar');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('static label pairs', () => {
  it('links every label in index.html to a control by for/id or by wrapping it', () => {
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
    const problems: string[] = [];
    for (const match of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)) {
      const target = /\bfor="([^"]+)"/.exec(match[1])?.[1];
      if (target ? ids.has(target) : /<(input|select|textarea)\b/.test(match[2])) continue;
      problems.push(match[0].slice(0, 80));
    }
    expect(problems).toEqual([]);
  });

  it('has no generated label without for/id or a wrapped control, and no runtime label observer', () => {
    const problems: string[] = [];
    for (const file of ['app.js', 'operations.js', 'settings.js']) {
      const source = fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');
      for (const match of source.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)) {
        if (/\bfor=/.test(match[1]) || /<(input|select|textarea)\b/.test(match[2])) continue;
        problems.push(`${file}: ${match[0].slice(0, 80)}`);
      }
    }
    expect(problems).toEqual([]);
    expect(appJs).not.toContain('associateWorkspaceLabels');
  });
});

describe('restart wait', () => {
  function fixture(responses: Array<'down' | 'up'>) {
    const fetch = jest.fn(async () => {
      const next = responses.length > 1 ? responses.shift() : responses[0];
      if (next === 'down') throw new Error('connection refused');
      return { ok: true, json: async () => ({ ok: true, version: '1.0.0' }) };
    });
    let now = 0;
    const context = vm.createContext({
      fetch, encodeURIComponent, String, Math, Error, Promise,
      Date: { now: () => now },
      setTimeout: (fn: () => void, ms: number) => { now += ms; fn(); }
    });
    vm.runInContext(slice('async function pollServerHealth(', 'async function startUpdate('), context);
    return { fetch, run: (code: string) => vm.runInContext(code, context) };
  }

  it('waits until the server went away and answers again', async () => {
    const f = fixture(['up', 'down', 'down', 'up']);
    await expect(f.run('waitForRestartedServer(60000)')).resolves.toMatchObject({ ok: true });
    expect(f.fetch).toHaveBeenCalledTimes(4);
  });

  it('times out with guidance when the server never comes back', async () => {
    const f = fixture(['down']);
    await expect(f.run('waitForRestartedServer(5000)')).rejects.toThrow(/has not come back after 5 seconds.*process manager/);
  });

  it('does not report success when the server never stopped', async () => {
    const f = fixture(['up']);
    await expect(f.run('waitForRestartedServer(5000)')).rejects.toThrow(/did not stop/);
  });

  it('still waits for the target version after an update', async () => {
    const f = fixture(['up']);
    await expect(f.run("waitForUpdatedServer('2.0.0', 3000)")).rejects.toThrow('still reports version 1.0.0');
    await expect(f.run("waitForUpdatedServer('1.0.0', 3000)")).resolves.toMatchObject({ version: '1.0.0' });
  });
});

describe('audit metadata', () => {
  it('keeps every field and every full value reachable', () => {
    const context = vm.createContext({ esc: (value: unknown) => String(value).replace(/</g, '&lt;'), JSON, String, Object });
    vm.runInContext(slice('function auditMetadataMarkup(', 'function auditEventMarkup('), context);
    const markup = (value: unknown) => vm.runInContext('auditMetadataMarkup', context)(value) as string;
    const metadata = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`field${index + 1}`, `value ${index + 1}`]));
    const many = markup(metadata);
    expect(many).toContain('<details class="audit-more-details"><summary>+3 more fields</summary>');
    for (let index = 1; index <= 9; index++) expect(many).toContain(`<dt>field${index}</dt>`);
    const long = markup({ path: 'x'.repeat(80) });
    expect(long).toContain('<summary>Show full values</summary>');
    expect(markup({})).toContain('No additional details');
  });
});
