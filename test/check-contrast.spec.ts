import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = path.resolve(__dirname, '..', 'scripts', 'check-contrast.mjs');

function run(css?: string) {
  let file: string | undefined;
  if (css !== undefined) {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vb-contrast-')), 'styles.css');
    fs.writeFileSync(file, css);
  }
  const result = spawnSync(process.execPath, file ? [script, file] : [script], { encoding: 'utf8' });
  if (file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const lightTokens = `
  --ui-canvas: #f2f5fa; --ui-surface: #fff; --ui-surface-muted: #f5f7fb;
  --ui-ink: #172238; --ui-muted: #526178; --ui-subtle: #617087; --ui-navy: #192c4c;
  --ui-teal: #245bd7; --ui-teal-dark: #1b46af; --ui-teal-soft: #edf3ff; --ui-focus: var(--ui-teal);
  --ui-amber: var(--ui-warn-ink); --ui-amber-soft: #fff5df; --ui-red: #b34e50; --ui-red-soft: #fff0ef;
  --ui-warn-ink: #8a5310; --ui-warn-soft: #fff5df; --ui-danger-ink: #a3373b; --ui-danger-soft: #fff0ef;
  --ui-toast-bg: #192c4c; --ui-toast-danger-bg: #a3373b; --ui-toast-ink: #fff;
  --ink: var(--ui-ink); --muted: var(--ui-muted); --refresh-ink: var(--ui-ink); --refresh-muted: var(--ui-muted);
  --teal: var(--ui-teal); --teal-dark: var(--ui-teal-dark); --red: var(--ui-danger-ink); --gold: var(--ui-warn-ink);`;
const darkTokens = `
  --ui-canvas: #0e1728; --ui-surface: #172238; --ui-surface-muted: #121d30;
  --ui-ink: #e7edf8; --ui-muted: #b2bfd3; --ui-subtle: #a1aec4; --ui-navy: #e7edf8;
  --ui-teal: #8bb0ff; --ui-teal-dark: #b2caff; --ui-teal-soft: #22365b;
  --ui-warn-ink: #f2c47c; --ui-warn-soft: #3d3020; --ui-danger-ink: #ffa3a3; --ui-danger-soft: #45272b;
  --ui-amber-soft: #49391e; --ui-red: var(--ui-danger-ink); --ui-red-soft: #4a292d;
  --ui-toast-bg: #24375a; --ui-toast-danger-bg: #8f2f34;`;

describe('scripts/check-contrast.mjs', () => {
  it('passes for the shipped stylesheet', () => {
    const result = run();
    expect(result.output).toContain('Contrast check passed');
    expect(result.status).toBe(0);
  });

  it('passes for one token block per theme with accessible values', () => {
    const result = run(`:root {${lightTokens}}\nhtml[data-theme="dark"] {${darkTokens}}\nbody { color: var(--ui-ink); }`);
    expect(result.status).toBe(0);
  });

  it('fails when a theme has a second token block', () => {
    const result = run(`:root {${lightTokens}}\nhtml[data-theme="dark"] {${darkTokens}}\nhtml[data-theme="dark"] { --ui-ink: #fff; }`);
    expect(result.status).toBe(1);
    expect(result.output).toContain('expected one html[data-theme="dark"] token block, found 2');
  });

  it('fails when a text token drops below 4.5:1, including in the inheriting dark theme', () => {
    const result = run(`:root {${lightTokens.replace('--ui-muted: #526178', '--ui-muted: #73808d')}}\nhtml[data-theme="dark"] {${darkTokens.replace('--ui-muted: #b2bfd3;', '')}}`);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/light: --ui-muted on --ui-surface is 4\.0\d:1, needs 4\.5:1/);
    expect(result.output).toMatch(/dark: --ui-muted on --ui-surface is \d\.\d+:1, needs 4\.5:1/);
  });

  it('fails when the focus ring drops below 3:1', () => {
    const result = run(`:root {${lightTokens.replace('--ui-focus: var(--ui-teal)', '--ui-focus: #c9d6f5')}}\nhtml[data-theme="dark"] {${darkTokens}}`);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/light: --ui-focus on --ui-surface is \d\.\d+:1, needs 3:1/);
  });
});
