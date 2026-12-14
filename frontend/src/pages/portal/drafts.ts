// Field forms: drafts that survive closing the dialog or the app. Every change in the form dialog is saved to
// localStorage under the job and template (same keys as the plain-JS field app); the caller clears the draft once the
// form is submitted or queued. The dialog is the shared askFields one, with its `draft` hooks.
import { reactive } from 'vue';
import '@/shared/migrate-storage';
import { askFields } from '@/shared/dialogs';
import type { FieldSpec } from '@/shared/fields';
import { fmtDateTime } from '@/shared/format';

const PREFIX = 'fieldline.field.draft:';
const MAX_AGE_DAYS = 30;

export const draftKey = (jobId: string, templateKey: string): string => `${jobId}:${templateKey}`;

interface Draft { at: number; values: Record<string, unknown> }

export function loadDraft(key: string): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(PREFIX + key) ?? 'null') as Draft | null;
    return d && typeof d.values === 'object' ? d : null;
  } catch { return null; }
}
export function saveDraft(key: string, values: Record<string, unknown>): void {
  try { localStorage.setItem(PREFIX + key, JSON.stringify({ at: Date.now(), values })); } catch { /* storage full: the dialog still works */ }
}
export function clearDraft(key: string): void { localStorage.removeItem(PREFIX + key); }

/** Drafts for one job, as { templateKey, at }. */
export function draftsFor(jobId: string): { templateKey: string; at: number }[] {
  const out: { templateKey: string; at: number }[] = [];
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(`${PREFIX}${jobId}:`)) continue;
    const d = loadDraft(k.slice(PREFIX.length));
    if (d) out.push({ templateKey: k.slice(PREFIX.length + jobId.length + 1), at: d.at });
  }
  return out;
}

/** Drops drafts nobody came back to. */
export function pruneDrafts(days = MAX_AGE_DAYS): void {
  const cutoff = Date.now() - days * 86_400_000;
  for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) && (loadDraft(k.slice(PREFIX.length))?.at ?? 0) < cutoff) localStorage.removeItem(k);
}

/** The "Keep this draft?" question, drawn by DraftDialog.vue. */
export const draftPrompt = reactive<{ open: boolean; resolve: ((choice: 'keep' | 'discard' | 'edit') => void) | null }>({ open: false, resolve: null });

function askKeepOrDiscard(): Promise<'keep' | 'discard' | 'edit'> {
  return new Promise((resolve) => { draftPrompt.resolve = resolve; draftPrompt.open = true; });
}

/**
 * askFields with a draft. `key` names the draft (job + template). Returns { values, restored }: values is null when
 * the tech closed the form. The draft stays until the caller calls clearDraft (after submitting or queuing).
 */
export async function askWithDraft(
  title: string, fields: FieldSpec[],
  { key, initial = {}, intro, okLabel }: { key: string; initial?: Record<string, unknown>; intro?: string; okLabel?: string },
): Promise<{ values: Record<string, unknown> | null; restored: boolean }> {
  const saved = loadDraft(key);
  const note = saved ? `Draft restored from ${fmtDateTime(new Date(saved.at).toISOString())}. It is kept on this phone until you submit.` : null;
  const values = await askFields(title, fields, {
    initial: saved ? saved.values : initial,
    intro: [note, intro].filter(Boolean).join(' ') || undefined,
    okLabel,
    draft: {
      onChange: (v, dirty) => { if (dirty || saved) saveDraft(key, v); else clearDraft(key); },
      // Only asked once something changed: Escape and Cancel keep, discard or go back to editing.
      confirmClose: async () => {
        const choice = await askKeepOrDiscard();
        if (choice === 'edit') return false;
        if (choice === 'discard') clearDraft(key);
        return true;
      },
    },
  });
  return { values, restored: !!saved };
}
