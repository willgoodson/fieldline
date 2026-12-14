// Where published workflows name action targets in their Send and Notify steps.
import { api } from '@/shared/api';

export interface Use { workflow: string; name: string; version: number; where: string; action: string }
interface Step { type: string; target?: string }
interface Def { onCreate?: Step[]; transitions?: { key: string; name?: string; actions?: Step[] }[] }
interface Published { key: string; name: string; version: number; definition: Def }

/** Map key → every place a published workflow names it. */
export function targetUsage(workflows: Published[]): Map<string, Use[]> {
  const uses = new Map<string, Use[]>();
  for (const w of workflows) {
    const scan = (actions: Step[] | undefined, where: string) => {
      for (const a of actions ?? []) {
        if ((a.type === 'send' || a.type === 'notify') && a.target) uses.set(a.target, [...(uses.get(a.target) ?? []), { workflow: w.key, name: w.name, version: w.version, where, action: a.type }]);
      }
    };
    scan(w.definition.onCreate, 'when a job is created');
    for (const t of w.definition.transitions ?? []) scan(t.actions, t.name ?? t.key);
  }
  return uses;
}

export async function publishedWorkflows(): Promise<Published[]> {
  const list = (await api.get('/workflows')).data.items;
  const wanted = list.flatMap((w) => w.versions.filter((v) => v.status === 'published').map((v) => ({ key: w.key, name: w.name, version: Number(v.version) })));
  return Promise.all(wanted.map(async (w) => ({
    ...w, definition: (await api.get('/workflows/{key}/versions/{version}', { path: { key: w.key, version: w.version } })).data.definition as Def,
  })));
}

/** "Drop Install v3: Close (send), Request locate (notify)" lines, one per workflow. */
export function usesText(uses: Use[]): string[] {
  const byWf = new Map<string, string[]>();
  for (const u of uses) {
    const k = `${u.name} v${u.version}`;
    byWf.set(k, [...new Set([...(byWf.get(k) ?? []), `${u.where} (${u.action})`])]);
  }
  return [...byWf].map(([wf, where]) => `${wf}: ${where.join(', ')}`);
}
