// Locating things in JSON text: the offsets of a pointer such as /stages/2/key, and where a JSON.parse failure is.

interface Scalar { kind: 'scalar'; start: number; end: number }
interface Arr { kind: 'array'; start: number; end: number; items: Node[] }
interface Dict { kind: 'object'; start: number; end: number; members: Map<string, { ks: number; ke: number; v: Node }> }
type Node = Scalar | Arr | Dict;

/** Parse JSON text into a tree that remembers offsets (only called on text JSON.parse already accepted). */
function indexJson(text: string): Node {
  let i = 0;
  const ws = () => { while (i < text.length && /\s/.test(text[i]!)) i++; };
  const str = (): string => {
    const s = i;
    i++;
    while (text[i] !== '"') { if (text[i] === '\\') i++; i++; }
    i++;
    return JSON.parse(text.slice(s, i)) as string;
  };
  const val = (): Node => {
    ws();
    const start = i;
    if (text[i] === '{') {
      i++;
      const members = new Map<string, { ks: number; ke: number; v: Node }>();
      ws();
      if (text[i] === '}') { i++; return { kind: 'object', start, end: i, members }; }
      for (;;) {
        ws();
        const ks = i;
        const key = str();
        const ke = i;
        ws(); i++;
        members.set(key, { ks, ke, v: val() });
        ws();
        if (text[i] === ',') { i++; continue; }
        i++;
        break;
      }
      return { kind: 'object', start, end: i, members };
    }
    if (text[i] === '[') {
      i++;
      const items: Node[] = [];
      ws();
      if (text[i] === ']') { i++; return { kind: 'array', start, end: i, items }; }
      for (;;) {
        items.push(val());
        ws();
        if (text[i] === ',') { i++; continue; }
        i++;
        break;
      }
      return { kind: 'array', start, end: i, items };
    }
    if (text[i] === '"') { str(); return { kind: 'scalar', start, end: i }; }
    while (i < text.length && !/[,\]}\s]/.test(text[i]!)) i++;
    return { kind: 'scalar', start, end: i };
  };
  return val();
}

/** Text range for a JSON pointer such as /stages/2/key; falls back to the nearest ancestor that exists. */
export function locatePath(text: string, path: string): { start: number; end: number } | null {
  let node: Node;
  try { node = indexJson(text); } catch { return null; }
  let range = { start: node.start, end: Math.min(node.end, node.start + 1) };
  const segs = path.split('/').slice(1).filter((s) => s !== '').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  for (const seg of segs) {
    let next: Node | undefined;
    let member: { ks: number; ke: number; v: Node } | undefined;
    if (node.kind === 'object') { member = node.members.get(seg); next = member?.v; } else if (node.kind === 'array') next = node.items[Number(seg)];
    if (!next) break;
    node = next;
    if (next.kind === 'scalar') range = { start: next.start, end: next.end };
    else if (member) range = { start: member.ks, end: member.ke };
    else range = { start: next.start, end: next.start + 1 };
  }
  return range;
}

/** Line and column of a JSON.parse failure, across browsers' message formats. */
export function jsonErrorAt(text: string, err: Error): { pos: number; line: number; col: number } | null {
  const msg = String(err.message);
  let pos: number | null = null;
  const p = msg.match(/position (\d+)/);
  if (p) pos = Number(p[1]);
  else {
    const lc = msg.match(/line (\d+) column (\d+)/);
    if (lc) {
      const lines = text.split('\n');
      pos = lines.slice(0, Number(lc[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(lc[2]) - 1;
    }
  }
  if (pos == null) return null;
  pos = Math.min(pos, Math.max(0, text.length - 1));
  const before = text.slice(0, pos).split('\n');
  return { pos, line: before.length, col: (before.at(-1) as string).length + 1 };
}
