import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';

/**
 * Browser smoke test for the built app (see global-setup.ts for the seeded data). It fails on any
 * console error, uncaught page error or Content Security Policy violation, except the failed
 * requests a step declares it expects.
 */
const admin = { username: 'smoke-admin', password: 'Smoke-test-passphrase-42' };
const withDatabase = Boolean(process.env.VB_E2E_DB_HOST);
const widths = [320, 390, 768, 1440];
const routes = ['/', '/databases', '/storage', '/schedules', '/history', '/recovery', '/settings'];

type Problem = { kind: string; text: string; url: string };
// Top-level bindings of public/app.js, reachable from page.evaluate.
declare const realtimeSource: { close(): void; onerror(): void };
declare function connectRealtime(): void;

function watchPage(page: Page) {
  const problems: Problem[] = [];
  const expected: RegExp[] = [];
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() !== 'error') return;
    const url = message.location()?.url || '';
    // Chromium logs every 4xx/5xx response as "Failed to load resource"; allow only the declared ones.
    if (/Failed to load resource/.test(message.text()) && expected.some(pattern => pattern.test(url))) return;
    problems.push({ kind: 'console', text: message.text(), url });
  });
  page.on('pageerror', error => problems.push({ kind: 'pageerror', text: String(error?.stack || error), url: page.url() }));
  return {
    problems,
    expectFailedRequest(pattern: RegExp) { expected.push(pattern); },
    clearExpected() { expected.length = 0; }
  };
}


async function signIn(page: Page, setup: boolean) {
  const form = page.locator('#auth-form');
  await expect(form).toBeVisible();
  await expect(form.getByRole('heading')).toHaveText(setup ? 'Set up your control plane' : 'Welcome back');
  await form.locator('[name="username"]').fill(admin.username);
  await form.locator('[name="password"]').fill(admin.password);
  await form.locator('#auth-submit').click();
  await expect(page.locator('#app-shell')).toBeVisible();
  // Without client tools (as on CI) the first sign-in offers the tool setup dialog; close it.
  const tools = page.locator('#dependency-setup-modal');
  if (await tools.isVisible().catch(() => false)) await tools.locator('.modal-close').click();
  await expect(tools).toHaveCount(0);
}

async function horizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const offenders = [...document.querySelectorAll<HTMLElement>('body *')]
      .filter(element => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.right > width + 1 && getComputedStyle(element).position !== 'fixed'; })
      .slice(0, 5)
      .map(element => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${element.className && typeof element.className === 'string' ? `.${element.className.trim().split(/\s+/).join('.')}` : ''}`);
    return { scrollWidth: document.documentElement.scrollWidth, width, offenders };
  });
}

// Text whose rendered color against its nearest solid background is below WCAG AA. Text over
// gradients or images, hidden text and text inside translucent ancestors is skipped.
async function lowContrastText(page: Page) {
  return page.evaluate(() => {
    type Rgba = { r: number; g: number; b: number; a: number };
    const parse = (value: string): Rgba | null => {
      const match = value.match(/rgba?\(([^)]+)\)/);
      if (!match) return null;
      const [r, g, b, a = 1] = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r, g, b, a };
    };
    const blend = (top: Rgba, bottom: Rgba): Rgba => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 });
    const luminance = ({ r, g, b }: Rgba) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const background = (element: Element | null): Rgba | null => {
      const layers: Rgba[] = [];
      for (; element; element = element.parentElement) {
        const style = getComputedStyle(element);
        if (style.backgroundImage !== 'none') return null;
        const color = parse(style.backgroundColor);
        if (color && color.a > 0) { layers.push(color); if (color.a >= 1) break; }
      }
      let result: Rgba = { r: 255, g: 255, b: 255, a: 1 };
      for (const layer of layers.reverse()) result = blend(layer, result);
      return result;
    };
    const failures: string[] = [];
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent?.trim();
      const element = walker.currentNode.parentElement;
      if (!text || !element || seen.has(element)) continue;
      seen.add(element);
      const style = getComputedStyle(element);
      if (!element.getClientRects().length || style.visibility === 'hidden' || element.closest('[aria-hidden="true"], .toast, :disabled')) continue;
      let opacity = 1;
      for (let node: Element | null = element; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
      if (opacity < 0.99) continue;
      const back = background(element);
      const fore = parse(style.color);
      if (!back || !fore) continue;
      const [high, low] = [luminance(blend(fore, back)), luminance(back)].sort((a, b) => b - a);
      const ratio = (high + 0.05) / (low + 0.05);
      const size = parseFloat(style.fontSize);
      const large = size >= 24 || (Number(style.fontWeight) >= 700 && size >= 18.66);
      if (ratio < (large ? 3 : 4.5)) failures.push(`${ratio.toFixed(2)}:1 ${element.tagName.toLowerCase()}.${String(element.className).trim().split(/\s+/).join('.')} "${text.slice(0, 30)}"`);
    }
    return failures;
  });
}

test('first admin, sign-in, schedule form, restore dialog keyboard path and responsive themes', async ({ page, context }) => {
  const cspViolations: string[] = [];
  await context.exposeBinding('__vbReportCspViolation', (_source, text: string) => { cspViolations.push(text); });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', event => { void (window as any).__vbReportCspViolation(`${location.pathname} ${event.violatedDirective}: ${event.blockedURI || 'inline'} (${event.sourceFile || 'document'}:${event.lineNumber})`); });
  });
  const watcher = watchPage(page);

  await test.step('create the first administrator', async () => {
    await page.goto('/');
    await signIn(page, true);
  });

  await test.step('sign out and sign in again', async () => {
    // After the reload the app probes the session; a 401 from /api/auth/me is how it finds none.
    watcher.expectFailedRequest(/\/api\/auth\/me$/);
    // Keyboard: the confirmation is an alertdialog; Escape cancels and focus returns to the opener.
    const logout = page.locator('#logout');
    await logout.focus();
    await page.keyboard.press('Enter');
    const confirm = page.getByRole('alertdialog', { name: 'Sign out of VaultBack?' });
    await expect(confirm).toBeVisible();
    await expect(confirm).toHaveAttribute('aria-modal', 'true');
    expect(await confirm.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(logout).toBeFocused();
    await logout.click();
    await expect(confirm).toBeVisible();
    // Sign-out reloads the page; wait for that load so the setup form is not matched again.
    await Promise.all([page.waitForEvent('load'), confirm.getByRole('button', { name: 'Sign out', exact: true }).click()]);
    await signIn(page, false);
    watcher.clearExpected();
  });

  await test.step('unchanged form dialog closes on Escape and returns focus', async () => {
    await page.goto('/databases');
    const opener = page.locator('#new-connection');
    await expect(opener).toBeVisible();
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add database' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(dialog.locator('[name="name"]')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });

  await test.step('schedule form', async () => {
    await page.goto('/schedules');
    await expect(page.locator('#view-jobs')).toBeVisible();
    await expect(page.locator('#view-jobs')).toContainText('Smoke nightly');
    if (!withDatabase) watcher.expectFailedRequest(/\/api\/connections\/[^/]+\/databases$/);
    const opener = page.locator('#new-job');
    await opener.focus();
    await page.keyboard.press('Enter');
    const form = page.locator('#job-form');
    await expect(form.getByRole('heading', { name: 'Create schedule' })).toBeVisible();
    await expect(form).toHaveAttribute('role', 'dialog');
    await expect(page.getByRole('dialog', { name: 'Create schedule' })).toBeVisible();
    await form.locator('[name="name"]').fill('Smoke created schedule');
    await form.locator('#job-storages input[name="storageTargetIds"]').first().check();
    await form.locator('#job-connections input[name="connectionIds"]').first().check();
    if (withDatabase) {
      const databases = form.locator('input[name="databases"]');
      await expect(databases.first()).toBeVisible({ timeout: 30_000 });
      await databases.first().check();
      await form.locator('#save-form').click();
      await expect(page.locator('#toast')).toContainText('Schedule saved');
      await expect(form).toBeHidden();
      await expect(page.locator('#view-jobs')).toContainText('Smoke created schedule');
    } else {
      await expect(form.locator('#job-database-scope')).toContainText('Unable to load databases', { timeout: 30_000 });
      // The server, not only the form, refuses a schedule without a database.
      watcher.expectFailedRequest(/\/api\/jobs$/);
      await form.locator('#save-form').click();
      await expect(page.locator('#toast')).toContainText(/database/i);
      // The form has unsaved input: Escape asks first, and "Keep editing" keeps every value.
      await page.keyboard.press('Escape');
      const discard = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
      await expect(discard).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(discard).toHaveCount(0);
      await expect(form).toBeVisible();
      await expect(form.locator('[name="name"]')).toHaveValue('Smoke created schedule');
      expect(await form.evaluate(element => element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(discard).toBeVisible();
      await expect(discard.getByRole('button', { name: 'Discard changes' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(form).toBeHidden();
      await expect(opener).toBeFocused();
      await expect(page.locator('#view-jobs')).not.toContainText('Smoke created schedule');
    }
    watcher.clearExpected();
  });

  await test.step('restore dialog keyboard path', async () => {
    // loadAll() renders the history table early, then re-renders it once its last request
    // (/api/storage/health) returns. Wait for that, so the focused opener is not replaced mid-step.
    const settled = page.waitForResponse(response => response.url().endsWith('/api/storage/health'));
    await page.goto('/history');
    await (await settled).finished();
    const opener = page.locator('#view-runs button[data-action="openRestoreModal"]').first();
    await expect(opener).toBeVisible();
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.locator('#restore-modal');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('role', 'dialog');
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(dialog.locator('.modal-close')).toBeFocused();
    // Tab and Shift+Tab stay inside the dialog.
    for (let index = 0; index < 12; index++) {
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
    }
    await dialog.locator('.modal-close').focus();
    await page.keyboard.press('Shift+Tab');
    expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();

    // A re-render of the history table while the dialog is open replaces the opener; focus
    // returns to the re-rendered button for the same backup instead of being lost.
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    const original = await opener.elementHandle();
    await page.evaluate(() => (window as any).renderRuns());
    expect(await original!.evaluate(element => element.isConnected)).toBe(false);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  await test.step('recovery server dialog opens once on a direct page load', async () => {
    // A direct load of /recovery renders the page before the top-level listeners are bound; the
    // opener must still be bound once, so one dialog opens and Escape leaves none behind.
    await page.goto('/recovery');
    const opener = page.locator('#new-recovery-connection');
    await expect(opener).toBeVisible();
    await opener.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add recovery test server' });
    await expect(dialog).toHaveCount(1);
    await expect(page.locator('#recovery-connection-name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#recovery-connection-modal')).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(await page.evaluate(() => document.body.classList.contains('modal-open'))).toBe(false);
  });

  await test.step('status indicators, toggle semantics and toasts', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expect(page.locator('#app-shell')).toBeVisible();

    // The pill follows the server's encryption-key check; the chip follows the live stream.
    await expect(page.locator('#security-pill')).toHaveAttribute('data-state', 'protected');
    const chip = page.locator('#live-connection-chip');
    await expect(chip).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    await expect(chip).toHaveText('Live updates');
    // A dropped stream the browser gave up on is reported as stale, and a reconnect clears it.
    // realtimeSource and connectRealtime are top-level bindings of public/app.js (a classic script).
    await page.evaluate(() => { realtimeSource.close(); realtimeSource.onerror(); });
    await expect(chip).toHaveAttribute('data-state', 'stale');
    await expect(chip).toContainText(/^Stale since /);
    await page.evaluate(() => connectRealtime());
    await expect(chip).toHaveAttribute('data-state', 'live', { timeout: 15_000 });

    // Toggles keep one name; the state is aria-pressed or aria-expanded.
    const theme = page.getByRole('button', { name: 'Dark mode', exact: true });
    const before = await theme.getAttribute('aria-pressed');
    await theme.focus();
    await page.keyboard.press('Enter');
    await expect(theme).toHaveAttribute('aria-pressed', before === 'true' ? 'false' : 'true');
    await page.keyboard.press('Enter');
    await expect(theme).toHaveAttribute('aria-pressed', String(before));
    const sidebar = page.getByRole('button', { name: 'Sidebar', exact: true });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');
    await sidebar.focus();
    await page.keyboard.press('Enter');
    await expect(sidebar).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');

    // Errors are alerts that stay until dismissed; successes are status messages that hide.
    const toast = page.locator('#toast');
    await page.evaluate(() => (window as any).toast('Smoke error toast', true));
    await expect(page.getByRole('alert')).toHaveText('Smoke error toast');
    await page.waitForTimeout(6000);
    await expect(toast).toHaveClass(/\bshow\b/);
    await page.locator('#toast-close').focus();
    await page.keyboard.press('Enter');
    await expect(toast).not.toHaveClass(/\bshow\b/);
    await page.evaluate(() => (window as any).toast('Smoke saved toast'));
    await expect(page.locator('#toast-status')).toHaveText('Smoke saved toast');
    await expect(toast).not.toHaveClass(/\bshow\b/, { timeout: 8000 });
  });

  for (const theme of ['light', 'dark'] as const) {
    await test.step(`${theme} theme: focus ring and touch targets`, async () => {
      await context.addCookies([{ name: 'vb_theme', value: theme, url: page.url() }]);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto('/history');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      // Every keyboard-focused control, form fields included, shows the solid 2px --ui-focus outline.
      const focusColor = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--ui-focus)';
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      for (const selector of ['#execution-status', '#refresh-runs', '#primary-navigation [data-view="runs"]', '#theme-toggle']) {
        const control = page.locator(selector).first();
        // After a key press, programmatic focus counts as keyboard focus (:focus-visible), as Tab would.
        await page.keyboard.press('Shift');
        await control.focus();
        await expect(control, `${theme} ${selector} keyboard focus`).toBeFocused();
        expect(await control.evaluate(element => element.matches(':focus-visible')), `${theme} ${selector} :focus-visible`).toBe(true);
        const outline = await control.evaluate(element => { const style = getComputedStyle(element); return `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`; });
        expect(outline, `${theme} ${selector} focus ring`).toBe(`solid 2px ${focusColor}`);
      }
      // WCAG 2.5.8: visible controls are at least 24x24 px. Inline text links are exempt, and so are
      // backup activity cells, whose action (open Backup history) has a full-size button beside them.
      for (const route of ['/', '/history', '/recovery', '/settings']) {
        await page.goto(route);
        await expect(page.locator('#app-shell')).toBeVisible();
        await page.waitForTimeout(250);
        const small = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('button, a[href], select, textarea, summary, input:not([type=hidden]):not([type=checkbox]):not([type=radio])')]
          .filter(element => {
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            if (!rect.width || !rect.height || style.visibility === 'hidden') return false;
            if (element.tagName === 'A' && style.display === 'inline') return false;
            if (element.classList.contains('backup-activity-cell')) return false;
            return rect.width < 24 || rect.height < 24;
          })
          .map(element => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''} ${(element.textContent || '').trim().slice(0, 30)}`));
        expect(small, `${theme} ${route}: controls under 24x24 px`).toEqual([]);
      }
      // WCAG 1.4.3: rendered text on solid backgrounds meets 4.5:1 (3:1 for large text).
      for (const route of ['/guide', '/history', '/recovery']) {
        await page.goto(route);
        await expect(page.locator('#app-shell')).toBeVisible();
        await page.waitForTimeout(250);
        expect(await lowContrastText(page), `${theme} ${route}: text below WCAG AA contrast`).toEqual([]);
      }
    });


    await test.step(`${theme} theme at ${widths.join(', ')} px`, async () => {
      await context.addCookies([{ name: 'vb_theme', value: theme, url: page.url() }]);
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        for (const route of routes) {
          await page.goto(route);
          await expect(page.locator('#app-shell')).toBeVisible();
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          // The live update stream keeps the network busy, so wait for rendering instead of network idle.
          await page.waitForTimeout(250);
          const overflow = await horizontalOverflow(page);
          expect(overflow, `${theme} ${width}px ${route}: horizontal overflow ${JSON.stringify(overflow)}`).toMatchObject({ scrollWidth: overflow.width });
        }
        if (width < 768) {
          // The closed off-canvas navigation is aria-hidden, so Tab must not move focus into it.
          await page.goto('/');
          await expect(page.locator('#app-shell')).toBeVisible();
          await expect(page.locator('#primary-navigation')).toHaveAttribute('aria-hidden', 'true');
          const hiddenFocus: string[] = [];
          for (let index = 0; index < 12; index++) {
            await page.keyboard.press('Tab');
            const focused = await page.evaluate(() => { const active = document.activeElement; return active?.closest('[aria-hidden="true"]') ? `${active.tagName.toLowerCase()}#${active.id}` : ''; });
            if (focused) hiddenFocus.push(focused);
          }
          expect(hiddenFocus, `${theme} ${width}px: focus inside the hidden navigation`).toEqual([]);
          // Opening the menu makes the navigation reachable again.
          await page.locator('#mobile-menu-toggle').click();
          await expect(page.locator('#primary-navigation')).toHaveAttribute('aria-hidden', 'false');
          await expect(page.locator('#sidebar-toggle')).toBeFocused();
          await page.keyboard.press('Escape');
          await expect(page.locator('#mobile-menu-toggle')).toBeFocused();
        }
      }
    });
  }

  expect(cspViolations, 'Content Security Policy violations').toEqual([]);
  expect(watcher.problems, 'console errors, page errors or unexpected failed requests').toEqual([]);
});
