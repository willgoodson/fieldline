// Toasts: one short message at the bottom of the page, above the safe area and above any sticky bottom bar (ToastHost.vue
// measures elements marked data-bottom-bar). Only one shows at a time: a new toast replaces the one on screen. A tap dismisses it. An optional action adds a button (and keeps the toast for 8s).
// `toast('Saved')`, `toast('Could not save', 'err')`. Info goes after about 3s, a warning after 4s and an error after 6s.
import { reactive } from 'vue';

export type ToastKind = '' | 'warn' | 'err';
/** One follow-up on a toast, such as "Add location". It is a real button, so keyboard and touch users can reach it. */
export interface ToastAction { label: string; run: () => void }
export interface Toast { id: number; message: string; kind: ToastKind; action?: ToastAction }

export const toasts = reactive<Toast[]>([]);
let next = 1;
let timer: ReturnType<typeof setTimeout> | undefined;

export function dismissToast(id: number): void {
  const i = toasts.findIndex((x) => x.id === id);
  if (i >= 0) toasts.splice(i, 1);
}

export function toast(message: string, kind: ToastKind = '', action?: ToastAction): void {
  const t: Toast = { id: next++, message, kind, action };
  clearTimeout(timer);
  toasts.splice(0, toasts.length, t);
  timer = setTimeout(() => dismissToast(t.id), kind === 'err' ? 6000 : action ? 8000 : kind ? 4000 : 3000);
}
