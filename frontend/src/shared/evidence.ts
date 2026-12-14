// Logic behind the evidence components (SubmissionView, PhotoGrid, PhotoViewer): what an attachment is, how to get
// a link to show it, and how a submitted form answer reads.
import { api, type Answer } from './api';
import { cap, fmtDateTime, humanize } from './format';
import { fieldsFromSchema, type FieldSpec, type FieldUi, type JsonSchema } from './fields';

export type Attachment = Answer<'/jobs/{id}/attachments', 'get'>['items'][number];
export type FormSubmission = Answer<'/jobs/{id}/forms', 'get'>['items'][number];
/** A form template version as the API returns it (schema and ui are free-form objects there). */
export interface FormTemplate { name: string; version?: number; schema?: JsonSchema; ui?: FieldUi }

/** A photo or file to show: an API attachment, or a queued one with a blob `url` (field app offline queue). */
export interface EvidenceItem {
  id?: string;
  url?: string;
  downloadUrl?: string | null;
  filename?: string;
  contentType?: string | null;
  sizeBytes?: number;
  caption?: string | null;
  kind?: string;
  capturedAt?: string | null;
  createdAt?: string;
  tags?: string[];
  /** Field app: the signed-in person took this photo, so they may delete it. */
  mine?: boolean;
  /** Field app: not uploaded yet, only on this phone. */
  queued?: boolean;
}

export const isImage = (a: EvidenceItem): boolean =>
  /^image\//.test(a.contentType ?? '') || (!a.contentType && /\.(jpe?g|png|gif|webp|heic)$/i.test(a.filename ?? ''));
export const extOf = (name: string | undefined): string => /\.([a-z0-9]{1,5})$/i.exec(name ?? '')?.[1] ?? 'file';
export const itemLabel = (a: EvidenceItem, fallback: string): string => a.caption || a.filename || fallback;

// Download links are short-lived, so they are cached for a few minutes only.
const urlCache = new Map<string, { url: string; at: number }>();
const URL_TTL = 4 * 60_000;

/** A URL to show or download the item: a local blob URL, or a fresh download link for a stored attachment. */
export async function urlFor(item: EvidenceItem): Promise<string> {
  if (item.url) return item.url;
  if (!item.id) throw new Error('This file is not available.');
  if (item.downloadUrl && !urlCache.has(item.id)) return item.downloadUrl;
  const hit = urlCache.get(item.id);
  if (hit && hit.at > Date.now() - URL_TTL) return hit.url;
  const { data } = await api.get('/attachments/{id}', { path: { id: item.id } });
  if (!data.downloadUrl) throw new Error('This file is not available.');
  urlCache.set(item.id, { url: data.downloadUrl, at: Date.now() });
  return data.downloadUrl;
}

// ---------------------------------------------------------------------------
// Form answers
// ---------------------------------------------------------------------------

/** How one answer is drawn: plain text, a table of rows, or pre-formatted JSON. */
export type Shown =
  | { kind: 'text'; text: string }
  | { kind: 'table'; columns: { name: string; label: string; spec: FieldSpec | null }[]; rows: Record<string, unknown>[] }
  | { kind: 'json'; text: string };

const isRows = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && !Array.isArray(x));

function table(rows: Record<string, unknown>[], columns?: FieldSpec[]): Shown {
  const cols = columns?.length
    ? columns.map((c) => ({ name: c.name, label: c.label, spec: c }))
    : [...new Set(rows.flatMap((r) => Object.keys(r ?? {})))].map((k) => ({ name: k, label: cap(humanize(k)), spec: null }));
  return { kind: 'table', columns: cols, rows };
}

/** The answer as it should be shown, or null when nothing is filled in. */
export function showValue(spec: FieldSpec | null, v: unknown): Shown | null {
  if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return null;
  switch (spec?.type) {
    case 'boolean': return { kind: 'text', text: v ? 'Yes' : 'No' };
    case 'enum': return { kind: 'text', text: spec.optionLabels?.[String(v)] ?? cap(humanize(String(v))) };
    case 'datetime': return { kind: 'text', text: fmtDateTime(String(v)) };
    case 'date': return { kind: 'text', text: new Date(`${String(v)}T00:00:00`).toLocaleDateString([], { dateStyle: 'medium' }) };
    case 'list': return { kind: 'text', text: Array.isArray(v) ? v.join(', ') : String(v) };
    case 'rows': return Array.isArray(v) ? table(v as Record<string, unknown>[], spec.columns) : { kind: 'text', text: String(v) };
    default: break;
  }
  if (isRows(v)) return table(v);
  if (Array.isArray(v)) return { kind: 'text', text: v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') };
  if (typeof v === 'object') return { kind: 'json', text: JSON.stringify(v, null, 2) };
  return { kind: 'text', text: String(v) };
}

/** One cell of a rows table, as text. */
export function cellText(spec: FieldSpec | null, v: unknown): string {
  const s = showValue(spec, v);
  return !s ? '' : s.kind === 'table' ? JSON.stringify(v) : s.text;
}

export interface AnswerRow { name: string; label: string; shown: Shown | null }

/** Every question of the template (and any extra keys in the answer) with its answer. */
export function answerRows(template: FormTemplate | null, data: Record<string, unknown>): AnswerRow[] {
  const specs = template?.schema ? fieldsFromSchema(template.schema, template.ui ?? {}) : [];
  const known = new Set(specs.map((s) => s.name));
  const extra = Object.keys(data).filter((k) => !known.has(k)).map((k) => ({ name: k, label: cap(humanize(k)), spec: null as FieldSpec | null }));
  return [...specs.map((s) => ({ name: s.name, label: s.label, spec: s as FieldSpec | null })), ...extra]
    .map((r) => ({ name: r.name, label: r.label, shown: showValue(r.spec, data[r.name]) }));
}
