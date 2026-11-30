#!/usr/bin/env node
// Checks the theme color tokens in public/styles.css against WCAG 2.2 AA contrast.
//
// Rules enforced:
// - exactly one `:root` block and one `html[data-theme="dark"]` block declare custom properties;
// - every text token reaches 4.5:1 against each background token it is drawn on, in both themes;
// - the focus ring token reaches 3:1 against every background it can sit next to (WCAG 1.4.11).
// The dark theme inherits every token it does not redefine, as the cascade does.
//
// Usage: node scripts/check-contrast.mjs [path/to/styles.css]   (exits 1 on any failure)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.resolve(process.argv[2] || path.join(root, 'public', 'styles.css'));

const SURFACES = ['--ui-surface', '--ui-surface-muted', '--ui-canvas'];
const TEXT_ON_SURFACES = [
  '--ui-ink', '--ui-muted', '--ui-subtle', '--ui-navy', '--ui-teal', '--ui-teal-dark',
  '--ui-amber', '--ui-red', '--ui-warn-ink', '--ui-danger-ink',
  '--ink', '--muted', '--refresh-ink', '--refresh-muted', '--teal', '--teal-dark', '--red', '--gold'
];
// [text token, background token] pairs used together by components (badges, callouts, toasts).
const TEXT_PAIRS = [
  ['--ui-ink', '--ui-teal-soft'], ['--ui-muted', '--ui-teal-soft'], ['--ui-teal-dark', '--ui-teal-soft'],
  ['--ui-warn-ink', '--ui-warn-soft'], ['--ui-danger-ink', '--ui-danger-soft'],
  ['--ui-amber', '--ui-amber-soft'], ['--ui-red', '--ui-red-soft'],
  ['--ui-toast-ink', '--ui-toast-bg'], ['--ui-toast-ink', '--ui-toast-danger-bg']
];
const FOCUS = { token: '--ui-focus', against: [...SURFACES, '--ui-teal-soft'] };
const TEXT_MIN = 4.5;
const NON_TEXT_MIN = 3;

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Returns every rule as { selector, body } at any nesting depth (at-rule preludes are skipped). */
function rules(css) {
  const found = [];
  const stack = [];
  let start = 0;
  for (let index = 0; index < css.length; index++) {
    const char = css[index];
    if (char === '{') {
      stack.push({ selector: css.slice(start, index).trim(), open: index + 1 });
      start = index + 1;
    } else if (char === '}') {
      const rule = stack.pop();
      if (rule && !rule.selector.startsWith('@')) found.push({ selector: rule.selector, body: css.slice(rule.open, index) });
      start = index + 1;
    } else if (char === ';' && stack.length === 0) {
      start = index + 1;
    }
  }
  return found;
}

function declarations(body) {
  const tokens = {};
  // Nested blocks never occur inside a token block; only top-level custom properties count.
  for (const part of body.split(';')) {
    const match = part.match(/^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/);
    if (match) tokens[match[1]] = match[2];
  }
  return tokens;
}

export function tokenBlocks(css) {
  const all = rules(stripComments(css));
  const normalize = selector => selector.replace(/\s+/g, ' ').replace(/'/g, '"');
  const withTokens = all.filter(rule => Object.keys(declarations(rule.body)).length);
  const light = withTokens.filter(rule => normalize(rule.selector) === ':root');
  const dark = withTokens.filter(rule => normalize(rule.selector) === 'html[data-theme="dark"]');
  return { light, dark };
}

function resolve(name, tokens, seen = new Set()) {
  if (seen.has(name)) throw new Error(`circular token reference at ${name}`);
  const value = tokens[name];
  if (value === undefined) return undefined;
  seen.add(name);
  return value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/g, (_all, ref, fallback) => {
    const resolved = resolve(ref, tokens, new Set(seen));
    return resolved ?? (fallback ? fallback.trim() : `var(${ref})`);
  });
}

export function parseColor(value) {
  if (!value) return null;
  const text = value.trim().toLowerCase();
  if (text === 'white') return [255, 255, 255, 1];
  if (text === 'black') return [0, 0, 0, 1];
  let match = text.match(/^#([0-9a-f]{3,8})$/);
  if (match) {
    let hex = match[1];
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map(c => c + c).join('');
    const alpha = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), alpha];
  }
  match = text.match(/^rgba?\(([^)]+)\)$/);
  if (match) {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean);
    const channel = part => (part.endsWith('%') ? (parseFloat(part) / 100) * 255 : parseFloat(part));
    const alpha = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    return [channel(parts[0]), channel(parts[1]), channel(parts[2]), alpha];
  }
  return null;
}

function luminance([r, g, b]) {
  const linear = channel => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** Contrast ratio; a translucent foreground is composited over the (opaque) background first. */
export function contrast(foreground, background) {
  const alpha = foreground[3];
  const mixed = [0, 1, 2].map(i => foreground[i] * alpha + background[i] * (1 - alpha));
  const a = luminance(mixed);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function check(css) {
  const failures = [];
  const results = [];
  const { light, dark } = tokenBlocks(css);
  if (light.length !== 1) failures.push(`expected one :root token block, found ${light.length}`);
  if (dark.length !== 1) failures.push(`expected one html[data-theme="dark"] token block, found ${dark.length}`);
  if (!light.length) return { failures, results };
  const lightTokens = Object.assign({}, ...light.map(rule => declarations(rule.body)));
  const darkTokens = { ...lightTokens, ...Object.assign({}, ...dark.map(rule => declarations(rule.body))) };
  const themes = { light: lightTokens, dark: darkTokens };

  const pairs = [];
  for (const text of TEXT_ON_SURFACES) for (const surface of SURFACES) pairs.push([text, surface, TEXT_MIN]);
  for (const [text, surface] of TEXT_PAIRS) pairs.push([text, surface, TEXT_MIN]);
  for (const surface of FOCUS.against) pairs.push([FOCUS.token, surface, NON_TEXT_MIN]);

  for (const [theme, tokens] of Object.entries(themes)) {
    for (const [fgName, bgName, minimum] of pairs) {
      const fg = parseColor(resolve(fgName, tokens));
      const bg = parseColor(resolve(bgName, tokens));
      if (!fg || !bg || bg[3] < 1) {
        failures.push(`${theme}: cannot resolve ${!fg ? fgName : bgName} to an opaque color (${resolve(!fg ? fgName : bgName, tokens)})`);
        continue;
      }
      const ratio = contrast(fg, bg);
      results.push({ theme, fgName, bgName, ratio, minimum });
      if (ratio < minimum) failures.push(`${theme}: ${fgName} on ${bgName} is ${ratio.toFixed(2)}:1, needs ${minimum}:1`);
    }
  }
  return { failures, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { failures, results } = check(fs.readFileSync(file, 'utf8'));
  const lowest = [...results].sort((a, b) => a.ratio / a.minimum - b.ratio / b.minimum).slice(0, 5);
  for (const item of lowest) console.log(`lowest: ${item.theme} ${item.fgName} on ${item.bgName} ${item.ratio.toFixed(2)}:1 (min ${item.minimum})`);
  if (failures.length) {
    console.error(`Contrast check failed for ${path.relative(root, file)}:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`Contrast check passed: ${results.length} token pairs in light and dark themes.`);
}
