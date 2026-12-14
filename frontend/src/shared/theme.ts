// Light / dark theme. "auto" follows the device; the choice is kept per browser under `fieldline.theme`.
// The first paint is handled by theme-init.js (inlined in each page's head); this is the toggle.
import { ref } from 'vue';
import './migrate-storage';

export type ThemePref = 'auto' | 'light' | 'dark';
const KEY = 'fieldline.theme';
const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function read(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch { return 'auto'; }
}

export const themePref = ref<ThemePref>(read());

function apply(): void {
  const dark = themePref.value === 'dark' || (themePref.value === 'auto' && !!media?.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

/** Automatic, then light, then dark. */
export function cycleTheme(): void {
  themePref.value = { auto: 'light', light: 'dark', dark: 'auto' }[themePref.value] as ThemePref;
  try { localStorage.setItem(KEY, themePref.value); } catch { /* private mode: this page only */ }
  apply();
}

/** Labels for the toggle button, as in the plain-JS pages. */
export const THEME_LABELS: Record<ThemePref, { glyph: string; label: string }> = {
  auto: { glyph: '◐', label: 'Theme: automatic (follows this device)' },
  light: { glyph: '☀', label: 'Theme: light' },
  dark: { glyph: '☾', label: 'Theme: dark' },
};

apply();
media?.addEventListener?.('change', apply);
window.addEventListener('storage', (e) => { if (e.key === KEY) { themePref.value = read(); apply(); } });
