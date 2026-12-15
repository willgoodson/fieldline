// CSV in and out (RFC 4180): quoted cells may hold commas, quotes and line breaks. Spreadsheets in some locales
// write semicolons or tabs instead of commas; the reader picks whichever the header row uses most.

/** One cell for a CSV file. A value that a spreadsheet would run as a formula gets a leading ' (read back by `readCell`). */
export function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v);
  if (/^[=+@\t\r]/.test(s)) s = `'${s}`;
  return /[",;\n\r\t]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** A whole CSV file (with a byte-order mark, so spreadsheets read it as UTF-8). */
export function toCsv(rows: unknown[][]): string {
  return `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** Undoes the formula guard of `csvCell`. */
export const readCell = (s: string): string => (/^'[=+@\t\r]/.test(s) ? s.slice(1) : s);

function delimiterOf(text: string): string {
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const count = (d: string) => firstLine.split(d).length - 1;
  return [',', ';', '\t'].reduce((best, d) => (count(d) > count(best) ? d : best), ',');
}

/** Parses CSV text into rows of cells. Rows that are entirely empty are dropped. */
export function parseCsvText(input: string): string[][] {
  const text = input.replace(/^﻿/, '');
  const delim = delimiterOf(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(cell);
    if (row.some((c) => c !== '')) rows.push(row);
    row = [];
    cell = '';
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false;
      } else cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\r' || ch === '\n') {
      endRow();
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else cell += ch;
    i++;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}
