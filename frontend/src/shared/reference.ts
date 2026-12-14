// Reference data (job types, departments, crews, workflow stages), fetched once per page load. Each part is
// optional: a failed fetch leaves it empty. The lists are reactive, so names fill in as soon as they arrive.
import { shallowRef } from 'vue';
import { api, type Answer } from './api';
import { cap, humanize } from './format';

export type JobType = Answer<'/job-types', 'get'>['items'][number];
export type Department = Answer<'/departments', 'get'>['items'][number];
export type Crew = Answer<'/crews', 'get'>['items'][number];
export interface StageRef { key: string; name: string; workflow: string }

export const jobTypes = shallowRef<JobType[]>([]);
export const departments = shallowRef<Department[]>([]);
export const crews = shallowRef<Crew[]>([]);
/** Every stage of every workflow's latest published version. */
export const stages = shallowRef<StageRef[]>([]);

async function loadStages(): Promise<StageRef[]> {
  const wfs = (await api.get('/workflows')).data.items;
  const defs = await Promise.all(wfs.map(async (w) => {
    const v = [...w.versions].reverse().find((x) => x.status === 'published');
    if (!v) return null;
    try {
      const def = (await api.get('/workflows/{key}/versions/{version}', { path: { key: w.key, version: Number(v.version) } })).data.definition as { stages?: { key: string; name: string }[] };
      return { wf: w, def };
    } catch { return null; }
  }));
  return defs.flatMap((d) => (d ? (d.def.stages ?? []).map((s) => ({ key: s.key, name: s.name, workflow: d.wf.name })) : []));
}

let loading: Promise<void> | null = null;
/** Starts the fetches the first time it is called; resolves when all have finished (or failed). */
export function loadReference(): Promise<void> {
  loading ??= (async () => {
    const empty = <T>(): T[] => [];
    const [t, d, c, s] = await Promise.all([
      api.get('/job-types').then((r) => r.data.items).catch(empty<JobType>),
      api.get('/departments').then((r) => r.data.items).catch(empty<Department>),
      api.get('/crews').then((r) => r.data.items).catch(empty<Crew>),
      loadStages().catch(empty<StageRef>),
    ]);
    jobTypes.value = t;
    departments.value = d;
    crews.value = c;
    stages.value = s;
  })();
  return loading;
}

export const jobTypeOf = (key: string): JobType | null => jobTypes.value.find((t) => t.key === key) ?? null;
export const jobTypeName = (key: string): string => jobTypeOf(key)?.name ?? cap(humanize(key));
export const crewName = (id: string): string => crews.value.find((c) => c.id === id)?.name ?? id;
export const departmentName = (key: string | null | undefined): string =>
  key ? (departments.value.find((d) => d.key === key)?.name ?? cap(humanize(key))) : '';
