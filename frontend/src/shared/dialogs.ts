// Promise-style dialogs, opened from any code and drawn by the hosts AppShell mounts (ConfirmHost.vue, FieldsHost.vue).
//
//   if (await confirmDialog({ title: 'Delete this note?', okLabel: 'Delete note', danger: true })) ...
//   const values = await askFields('Reject entry', [{ name: 'note', label: 'Why?', type: 'textarea', required: true, ... }])
import { reactive } from 'vue';
import type { FieldSpec } from './fields';

export interface ConfirmOptions { title: string; message?: string; okLabel?: string; cancelLabel?: string; danger?: boolean }

export const confirmState = reactive<{ open: boolean; options: ConfirmOptions; resolve: ((ok: boolean) => void) | null }>({
  open: false, options: { title: '' }, resolve: null,
});

/** Asks a yes/no question. Resolves true on the main button, false on Cancel or Escape. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  confirmState.resolve?.(false);
  return new Promise((resolve) => {
    confirmState.options = options;
    confirmState.resolve = resolve;
    confirmState.open = true;
  });
}

export interface FieldsOptions {
  /** Prefills the fields (an object keyed by field path). */
  initial?: Record<string, unknown>;
  intro?: string;
  okLabel?: string;
  /**
   * Keeps a draft (the field app's forms): `onChange` gets what is filled in so far (half-typed fields skipped) and
   * whether it differs from the start; `confirmClose` runs when a form with changes is cancelled, and resolves true to close.
   */
  draft?: {
    onChange: (values: Record<string, unknown>, dirty: boolean) => void;
    confirmClose: () => Promise<boolean>;
  };
}

export const fieldsState = reactive<{
  open: boolean; title: string; fields: FieldSpec[]; options: FieldsOptions; resolve: ((v: Record<string, unknown> | null) => void) | null;
}>({ open: false, title: '', fields: [], options: {}, resolve: null });

/** Opens the field form and resolves with the values, or null if cancelled. */
export function askFields(title: string, fields: FieldSpec[], options: FieldsOptions = {}): Promise<Record<string, unknown> | null> {
  fieldsState.resolve?.(null);
  return new Promise((resolve) => {
    fieldsState.title = title;
    fieldsState.fields = fields;
    fieldsState.options = options;
    fieldsState.resolve = resolve;
    fieldsState.open = true;
  });
}
