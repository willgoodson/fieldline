// Reads the light and dark theme tokens from tokens.css and prints WCAG contrast ratios for the pairs Fieldline uses.
//   node .claude/skills/frontend-ui-ux/scripts/contrast.mjs [path/to/tokens.css] [--pair ink:panel ...]
// Text needs 4.5:1 (3:1 when large); UI boundaries and meaningful graphics need 3:1.
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args.find((a) => a.endsWith('.css')) ?? 'frontend/src/shared/styles/tokens.css';
const css = readFileSync(file, 'utf8');

function block(selector) {
  const i = css.indexOf(selector + ' {');
  return i < 0 ? '' : css.slice(i, css.indexOf('\n}', i));
}
function tokens(text) {
  const t = {};
  for (const m of text.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)) t[m[1]] = m[2];
  return t;
}
const light = tokens(block(':root'));
const dark = { ...light, ...tokens(block(':root[data-theme="dark"]')) };

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

const given = args.filter((a) => a.includes(':') && !a.endsWith('.css')).map((a) => a.split(':'));
const pairs = given.length ? given : [
  ['ink', 'panel'], ['ink-2', 'panel'], ['muted', 'panel'], ['muted', 'bg'], ['muted', 'subtle'], ['muted-2', 'panel'],
  ['accent', 'panel'], ['accent-ink', 'accent'], ['emergency', 'panel'], ['on-accent', 'emergency'],
  ['danger-ink', 'danger-bg'], ['warn-ink', 'warn-bg'], ['ok-ink', 'ok-bg'], ['info-ink', 'info-bg'], ['hold', 'info-bg'],
  ['line', 'panel'], ['line', 'panel-raised'], ['field-line', 'panel'], ['field-line', 'panel-raised'], ['high', 'panel'], ['ok', 'panel'],
];

console.log('pair'.padEnd(26), 'light'.padStart(6), 'dark'.padStart(6));
for (const [fg, bg] of pairs) {
  const cell = (t) => (t[fg] && t[bg] ? ratio(t[fg], t[bg]).toFixed(2) : 'n/a');
  const l = cell(light), d = cell(dark);
  const flag = [l, d].some((v) => v !== 'n/a' && Number(v) < 4.5) ? (([l, d].some((v) => Number(v) < 3)) ? '  < 3 (graphics fail too)' : '  < 4.5 (not for small text)') : '';
  console.log(`${fg} on ${bg}`.padEnd(26), l.padStart(6), d.padStart(6) + flag);
}
