// Toasts: short messages at the bottom of the page (the top on phones, clear of the main buttons); a tap dismisses one. `toast('Saved')`, `toast('Could not save', 'err')`.
// Errors and warnings stay longer. ToastHost.vue (mounted by AppShell) shows them.
import { reactive } from 'vue';

export type ToastKind = '' | 'warn' | 'err';
export interface Toast { id: number; message: string; kind: ToastKind }

export const toasts = reactive<Toast[]>([]);
let next = 1;

export function dismissToast(id: number): void {
  const i = toasts.findIndex((x) => x.id === id);
  if (i >= 0) toasts.splice(i, 1);
}

export function toast(message: string, kind: ToastKind = ''): void {
  const t: Toast = { id: next++, message, kind };
  toasts.push(t);
  setTimeout(() => dismissToast(t.id), kind ? 7000 : 3500);
}
