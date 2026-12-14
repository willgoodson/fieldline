// What publishing a draft changes compared with the latest published version.
import type { Definition } from './types';

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x));

export interface ListDiff {
  added: { key: string; name: string }[];
  removed: { key: string; name: string }[];
  changed: { key: string; name: string; fields: string[] }[];
}
export interface DefDiff { stages: ListDiff; transitions: ListDiff; topChanged: string[] }

type Keyed = { key: string; name: string; [k: string]: unknown };

function diffList(before: Keyed[] = [], after: Keyed[] = []): ListDiff {
  const a = new Map(before.map((x) => [x.key, x]));
  const b = new Map(after.map((x) => [x.key, x]));
  const out: ListDiff = { added: [], removed: [], changed: [] };
  for (const [k, x] of b) {
    const old = a.get(k);
    if (!old) out.added.push({ key: k, name: x.name });
    else if (canon(old) !== canon(x)) {
      const fields = [...new Set([...Object.keys(old), ...Object.keys(x)])].filter((f) => canon(old[f]) !== canon(x[f]));
      out.changed.push({ key: k, name: x.name, fields });
    }
  }
  for (const [k, x] of a) if (!b.has(k)) out.removed.push({ key: k, name: x.name });
  return out;
}

export function diffDefinitions(base: Definition | null, draft: Definition): DefDiff | null {
  if (!base) return null;
  const topChanged: string[] = [];
  if (base.initialStage !== draft.initialStage) topChanged.push(`Initial stage: ${base.initialStage} → ${draft.initialStage}`);
  if (canon(base.onCreate ?? []) !== canon(draft.onCreate ?? [])) topChanged.push('"When a job is created" actions changed');
  return { stages: diffList(base.stages, draft.stages), transitions: diffList(base.transitions, draft.transitions), topChanged };
}
