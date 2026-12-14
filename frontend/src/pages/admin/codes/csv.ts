// CSV import for T&M codes: parse the pasted text, then plan what each row would do against the current codes.
export interface CsvRow { line: number; cells: string[] }
export type Kind = 'labor' | 'material' | 'equipment' | 'unit';
export interface CodeValues { kind: Kind; name: string; unit: string; active: boolean }
export interface CodeLike { code: string; kind: string; name: string; unit: string; active: boolean }
export interface PlanRow { line: number; code: string; action: 'new' | 'change' | 'same' | 'error'; values?: CodeValues; note?: string }

/** Rows of cells from CSV text: commas or tabs (a spreadsheet paste), "quoted, cells" and "" escapes. */
export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  text.replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    const sep = line.includes('\t') && !line.includes(',') ? '\t' : ',';
    const cells: string[] = [];
    let cur = '', quoted = false;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (quoted) {
        if (ch === '"' && line[j + 1] === '"') { cur += '"'; j += 1; } else if (ch === '"') quoted = false; else cur += ch;
      } else if (ch === '"' && !cur.trim()) { quoted = true; cur = ''; } else if (ch === sep) { cells.push(cur.trim()); cur = ''; } else cur += ch;
    }
    cells.push(cur.trim());
    rows.push({ line: i + 1, cells });
  });
  return rows;
}

const KINDS: Record<string, Kind> = { labor: 'labor', labour: 'labor', equipment: 'equipment', material: 'material', materials: 'material', unit: 'unit', 'unit work': 'unit' };
const YES = ['', 'yes', 'y', 'true', '1', 'active'];
const NO = ['no', 'n', 'false', '0', 'inactive'];

/** What importing each row would do against the current codes: new, change, same, or error (with a note). */
export function importPlan(rows: CsvRow[], codes: CodeLike[]): PlanRow[] {
  const byCode = new Map(codes.map((c) => [c.code, c]));
  const seen = new Set<string>();
  const body = rows.length && /^code$/i.test(rows[0]?.cells[0] ?? '') ? rows.slice(1) : rows; // optional header row
  return body.map(({ line, cells }): PlanRow => {
    const [rawCode = '', rawKind = '', name = '', unit = '', rawActive = ''] = cells;
    const code = rawCode.toUpperCase();
    const kind = KINDS[rawKind.toLowerCase()];
    const act = rawActive.toLowerCase();
    const problem = !/^[A-Z0-9][A-Z0-9_.-]{0,63}$/.test(code) ? 'code: capital letters, digits, dot, dash and underscore'
      : seen.has(code) ? 'this code is listed twice'
        : !kind ? 'kind must be labor, equipment, material or unit'
          : !name ? 'name is missing'
            : !unit || unit.length > 20 ? 'unit is missing or longer than 20 characters'
              : !YES.includes(act) && !NO.includes(act) ? 'active must be yes or no'
                : null;
    seen.add(code);
    if (problem || !kind) return { line, code, action: 'error', note: problem ?? '' };
    const values: CodeValues = { kind, name, unit, active: !NO.includes(act) };
    const prev = byCode.get(code);
    if (!prev) return { line, code, values, action: 'new' };
    const changes = (['kind', 'name', 'unit', 'active'] as const).filter((k) => prev[k] !== values[k]);
    if (!changes.length) return { line, code, values, action: 'same' };
    const note = changes.includes('kind') || changes.includes('unit')
      ? `changes ${changes.join(', ')}; kind and unit are refused if entries use the code` : `changes ${changes.join(', ')}`;
    return { line, code, values, action: 'change', note };
  });
}
