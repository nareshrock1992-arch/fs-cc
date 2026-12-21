/**
 * UI Phase 1A — design tokens. frontend/src/ui/tokens.css is the one source; this app's
 * agent-desktop/src/ui/tokens.css is its byte-identical, synchronised copy. This test fails when:
 *  1. the copy differs from the source (line endings ignored — Windows checkouts may use CRLF), or
 *  2. any token this app shows resolves to a different value than before Phase 1A, in light or dark
 *     (tokens.css + this app's index.css, resolved the way the browser does on <html>).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const OWN = here('../tokens.css');
const SIBLING = here('../../../../frontend/src/ui/tokens.css');
const INDEX = here('../../index.css');
const SIBLING_APP = here('../../../../frontend/');
// In CI the copy check never skips (a moved/missing file fails). Locally it skips only when the
// whole frontend/ folder is absent (e.g. a copy of this app alone).
const SKIP_COPY_CHECK = !process.env.CI && !existsSync(SIBLING_APP);

/** :root / .dark rules in source order: [{ sel, decls: [[name, value]] }] (comments stripped). */
function tokenRules(css) {
  const out = [];
  const re = /(?:^|[\s;}])(:root|\.dark)\s*\{([^}]*)\}/g;
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let m;
  while ((m = re.exec(clean))) {
    const decls = [];
    for (const d of m[2].split(';')) {
      const mm = /^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(d);
      if (mm) decls.push([mm[1], mm[2].replace(/\s+/g, ' ')]);
    }
    out.push({ sel: m[1], decls });
    re.lastIndex = m.index + m[0].length - 1;
  }
  return out;
}

/** Resolved value of every token on <html> (light = :root only; dark = :root + .dark, last one wins). */
function resolve(rules, theme) {
  const raw = {};
  for (const r of rules) {
    if (r.sel === ':root' || (theme === 'dark' && r.sel === '.dark')) for (const [k, v] of r.decls) raw[k] = v;
  }
  const get = (k, seen = []) => {
    if (seen.includes(k)) throw new Error(`token cycle: ${[...seen, k].join(' → ')}`);
    if (raw[k] == null) throw new Error(`unknown token ${k}`);
    return raw[k].replace(/var\((--[\w-]+)\)/g, (_, n) => get(n, [...seen, k]));
  };
  return Object.fromEntries(Object.keys(raw).sort().map((k) => [k, get(k)]));
}

// Shared (portal) values: what every token in tokens.css resolved to in the portal before Phase 1A
// (from the old inline blocks; unchanged on screen).
const SHARED_LIGHT = {
    '--bg': '243 246 250', '--border': '220 228 237', '--border-strong': '197 208 221',
    '--brand-navy': '20 38 61', '--danger': '196 43 43', '--focus': '37 99 235',
    '--info': '37 89 199', '--ink': '23 35 52', '--ink-dim': '82 97 118',
    '--ink-faint': '102 117 138', '--panel-accent': '37 99 235', '--panel-bg': '243 246 250',
    '--panel-border': '220 228 237', '--panel-raised': '247 249 252', '--panel-surface': '255 255 255',
    '--primary': '37 99 235', '--primary-hover': '30 79 181', '--status-abandoned': '196 43 43',
    '--status-available': '18 128 92', '--status-error': '196 43 43', '--status-loggedout': '102 117 138',
    '--status-noanswer': '194 65 12', '--status-onbreak': '109 63 196', '--status-oncall': '37 89 199',
    '--status-ringing': '180 83 9', '--status-waiting': '180 83 9', '--success': '18 128 92',
    '--surface': '255 255 255', '--surface-2': '238 242 247', '--surface-raised': '247 249 252',
    '--text-disabled': '154 166 181', '--text-muted': '102 117 138', '--text-primary': '23 35 52',
    '--text-secondary': '82 97 118', '--warning': '180 83 9',
};
const SHARED_DARK = {
    '--bg': '6 11 23', '--border': '28 42 66', '--border-strong': '42 58 86',
    '--brand-navy': '20 38 61', '--danger': '240 106 106', '--focus': '96 165 250',
    '--info': '108 155 242', '--ink': '232 236 246', '--ink-dim': '139 153 184',
    '--ink-faint': '133 146 172', '--panel-accent': '37 99 235', '--panel-bg': '6 11 23',
    '--panel-border': '28 42 66', '--panel-raised': '17 27 46', '--panel-surface': '11 18 32',
    '--primary': '37 99 235', '--primary-hover': '30 79 181', '--status-abandoned': '240 106 106',
    '--status-available': '52 195 145', '--status-error': '240 106 106', '--status-loggedout': '140 153 176',
    '--status-noanswer': '242 138 74', '--status-onbreak': '169 139 240', '--status-oncall': '108 155 242',
    '--status-ringing': '240 164 58', '--status-waiting': '240 164 58', '--success': '52 195 145',
    '--surface': '11 18 32', '--surface-2': '17 27 46', '--surface-raised': '17 27 46',
    '--text-disabled': '100 112 138', '--text-muted': '133 146 172', '--text-primary': '232 236 246',
    '--text-secondary': '139 153 184', '--warning': '240 164 58',
};

// Desk-only values (the desk-only block in agent-desktop/src/index.css). Differences from the portal
// are kept as they were; aligning them is a later owner decision.
const EXPECTED_LIGHT = {
  ...SHARED_LIGHT,
  '--panel-raised': '238 242 247',    // portal: 247 249 252
  '--btn-call': '18 128 92', '--btn-danger': '196 43 43',   // desk only
};
const EXPECTED_DARK = {
  ...SHARED_DARK,
  '--panel-accent': '30 58 110',      // portal: 37 99 235
  '--btn-call': '18 128 92', '--btn-danger': '196 43 43',   // desk only
};

describe('design tokens — one source', () => {
  it.skipIf(SKIP_COPY_CHECK)('ui/tokens.css is identical to the source frontend/src/ui/tokens.css', () => {
    if (!existsSync(SIBLING)) throw new Error(`token copy missing: ${SIBLING}`);
    expect(read(OWN)).toBe(read(SIBLING));
  });

  it('tokens.css only sets CSS variables on :root and .dark', () => {
    const css = read(OWN).replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
    expect(selectors).toEqual([':root', '.dark']);
  });

  it('index.css imports tokens.css before the Tailwind layers', () => {
    const css = read(INDEX);
    const at = css.indexOf("@import './ui/tokens.css';");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(css.indexOf('@tailwind base;'));
  });
});

describe('design tokens — resolved values unchanged (Agent Desktop)', () => {
  const rules = [...tokenRules(read(OWN)), ...tokenRules(read(INDEX))];
  it('light', () => { expect(resolve(rules, 'light')).toEqual(EXPECTED_LIGHT); });
  it('dark', () => { expect(resolve(rules, 'dark')).toEqual(EXPECTED_DARK); });
});
