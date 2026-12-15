// Job import: which CSV column goes to which job field, and the rows that POST /jobs/import takes.
// The columns of "Export CSV" map themselves, so an exported file imports back unchanged.
import type { Body } from '@/shared/api';
import { readCell } from '@/shared/csv';

export type ImportRow = Body<'/jobs/import', 'post'>['rows'][number];
type JobTypeLike = { key: string; name: string; customFieldSchema?: unknown };

/** Where a column goes: '' (ignored), a job field, `address.<part>` or `customData.<key>`. */
export type Target = string;

export const FIELD_TARGETS: { value: Target; label: string }[] = [
  { value: 'externalId', label: 'External ID' },
  { value: 'externalRef', label: 'External ref (system:id)' },
  { value: 'jobType', label: 'Job type' },
  { value: 'title', label: 'Title' },
  { value: 'description', label: 'Description' },
  { value: 'priority', label: 'Priority' },
  { value: 'latitude', label: 'Latitude' },
  { value: 'longitude', label: 'Longitude' },
];
export const ADDRESS_PARTS = ['line1', 'line2', 'city', 'state', 'postcode', 'zip', 'country'];
const PRIORITIES = ['emergency', 'high', 'normal', 'low'];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The custom field keys of every job type. */
export function customKeys(types: JobTypeLike[]): string[] {
  const keys = new Set<string>();
  for (const t of types) {
    const props = (t.customFieldSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    Object.keys(props).forEach((k) => keys.add(k));
  }
  return [...keys].sort();
}

/** A first guess at where each column goes, from its header. */
export function guessTargets(headers: string[], types: JobTypeLike[]): Target[] {
  const n = headers.map(norm);
  const has = (k: string) => n.includes(k);
  const custom = new Map(customKeys(types).map((k) => [norm(k), k]));
  const hasAddressParts = headers.some((h) => /^address\./i.test(h.trim()));
  const taken = new Set<Target>();
  return headers.map((raw, i) => {
    const h = raw.trim();
    const k = n[i]!;
    let t: Target = '';
    const dotted = /^(address|customdata)\.(.+)$/i.exec(h);
    if (dotted) t = `${dotted[1]!.toLowerCase() === 'address' ? 'address' : 'customData'}.${dotted[2]!.trim()}`;
    else if (['externalid', 'extid', 'sourceid'].includes(k)) t = 'externalId';
    else if (['externalrefs', 'externalref'].includes(k)) t = 'externalRef';
    else if (['typekey', 'jobtypekey', 'jobtype'].includes(k) || (k === 'type' && !has('typekey') && !has('jobtypekey'))) t = 'jobType';
    else if (['title', 'summary'].includes(k)) t = 'title';
    else if (['description', 'notes'].includes(k)) t = 'description';
    else if (k === 'priority') t = 'priority';
    else if (['latitude', 'lat'].includes(k)) t = 'latitude';
    else if (['longitude', 'lon', 'lng', 'long'].includes(k)) t = 'longitude';
    else if (k === 'address' && !hasAddressParts) t = 'address.line1';
    else if (ADDRESS_PARTS.includes(k) && !hasAddressParts) t = `address.${k}`;
    else if (custom.has(k)) t = `customData.${custom.get(k)}`;
    if (t && taken.has(t)) t = '';
    if (t) taken.add(t);
    return t;
  });
}

export interface PlannedRow {
  /** Row number in the file, counting the header as 1. */
  line: number;
  ref: string;
  title: string;
  row: ImportRow | null;
  error: string;
}

/** Turns the data rows into import rows; rows that cannot be sent get an error instead. Empty cells are left out. */
export function planRows(data: string[][], targets: Target[], system: string, types: JobTypeLike[]): PlannedRow[] {
  const byKey = new Map(types.map((t) => [t.key, t.key]));
  const byName = new Map(types.map((t) => [t.name.trim().toLowerCase(), t.key]));
  const seen = new Map<string, number>();
  const sys = system.trim();
  return data.map((cells, i) => {
    const line = i + 2;
    const out: PlannedRow = { line, ref: '', title: '', row: null, error: '' };
    const row: Record<string, unknown> = {};
    const address: Record<string, string> = {};
    const custom: Record<string, string> = {};
    let rowSystem = sys;
    let externalId = '';
    let lat = '', lon = '';
    const problems: string[] = [];
    targets.forEach((t, c) => {
      const v = readCell(cells[c] ?? '');
      if (!t || v.trim() === '') return;
      if (t === 'externalId') externalId = v.trim();
      else if (t === 'externalRef') {
        const refs = v.trim().split(/\s+/).map((r) => { const at = r.indexOf(':'); return at > 0 ? [r.slice(0, at), r.slice(at + 1)] as const : null; }).filter((r) => r !== null);
        const pick = refs.find(([s]) => s === sys) ?? (sys ? undefined : refs[0]);
        if (pick && !externalId) { rowSystem = pick[0]; externalId = pick[1]; }
      } else if (t === 'jobType') {
        const key = byKey.get(v.trim()) ?? byName.get(v.trim().toLowerCase());
        if (key) row.jobType = key;
        else problems.push(`Unknown job type "${v.trim()}".`);
      } else if (t === 'title') row.title = v.trim();
      else if (t === 'description') row.description = v;
      else if (t === 'priority') {
        const p = v.trim().toLowerCase();
        if (PRIORITIES.includes(p)) row.priority = p;
        else problems.push(`Priority "${v.trim()}" is not emergency, high, normal or low.`);
      } else if (t === 'latitude') lat = v.trim();
      else if (t === 'longitude') lon = v.trim();
      else if (t.startsWith('address.')) address[t.slice(8)] = v.trim();
      else if (t.startsWith('customData.')) custom[t.slice(11)] = v;
    });
    if (lat || lon) {
      const la = Number(lat), lo = Number(lon);
      if (!lat || !lon || !Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) problems.push('Latitude and longitude must both be numbers on the map.');
      else row.location = { type: 'Point', coordinates: [lo, la] };
    }
    if (Object.keys(address).length) row.address = address;
    if (Object.keys(custom).length) row.customData = custom;
    out.ref = externalId ? `${rowSystem}:${externalId}` : '';
    out.title = typeof row.title === 'string' ? row.title : '';
    if (!externalId) problems.unshift('No external ID: jobs are matched by their external ref.');
    else if (!rowSystem) problems.unshift('Name the external system.');
    else if (seen.has(out.ref)) problems.unshift(`Same external ref as row ${seen.get(out.ref)}.`);
    else seen.set(out.ref, line);
    if (problems.length) out.error = problems.join(' ');
    else out.row = { system: rowSystem, externalId, ...row } as ImportRow;
    return out;
  });
}
