// Toasts: one short message at the bottom of the page, above the safe area and above any sticky bottom bar (ToastHost.vue
// measures elements marked data-bottom-bar). Only one shows at a time: a new toast replaces the one on screen. A tap dismisses it.
// `toast('Saved')`, `toast('Could not save', 'err')`. Info goes after about 3s, a warning after 4s and an error after 6s.
import { reactive } from 'vue';

export type ToastKind = '' | 'warn' | 'err';
export interface Toast { id: number; message: string; kind: ToastKind }

export const toasts = reactive<Toast[]>([]);
let next = 1;
let timer: ReturnType<typeof setTimeout> | undefined;

export function dismissToast(id: number): void {
  const i = toasts.findIndex((x) => x.id === id);
  if (i >= 0) toasts.splice(i, 1);
}

export function toast(message: string, kind: ToastKind = ''): void {
  const t: Toast = { id: next++, message, kind };
  clearTimeout(timer);
  toasts.splice(0, toasts.length, t);
  timer = setTimeout(() => dismissToast(t.id), kind === 'err' ? 6000 : kind ? 4000 : 3000);
}
