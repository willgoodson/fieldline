import type { Definition, Stage } from './types';

/** Columns by shortest distance from the initial stage; stages only reachable via "*" go last. */
export function layout(def: Definition): { level: Map<string, number>; columns: Map<number, Stage[]> } {
  const level = new Map<string, number>([[def.initialStage, 0]]);
  const queue = [def.initialStage];
  while (queue.length) {
    const cur = queue.shift() as string;
    for (const t of def.transitions) {
      if (t.from.includes(cur) && !level.has(t.to)) {
        level.set(t.to, (level.get(cur) as number) + 1);
        queue.push(t.to);
      }
    }
  }
  const maxLevel = Math.max(0, ...level.values());
  for (const s of def.stages) if (!level.has(s.key)) level.set(s.key, s.category === 'cancelled' || s.category === 'done' ? maxLevel : maxLevel + 1);
  const columns = new Map<number, Stage[]>();
  for (const s of def.stages) {
    const l = level.get(s.key) as number;
    if (!columns.has(l)) columns.set(l, []);
    (columns.get(l) as Stage[]).push(s);
  }
  // Terminal stages sit at the bottom of their column.
  for (const col of columns.values()) col.sort((a, b) => Number(['done', 'cancelled'].includes(a.category)) - Number(['done', 'cancelled'].includes(b.category)));
  return { level, columns };
}

export const NODE_W = 170;
export const NODE_H = 52;

/** Columns by distance from the initial stage, wrapping long chains onto new bands so a workflow fits the canvas. */
export function autoLayout(def: Definition, width = 0): Map<string, { x: number; y: number }> {
  const W = NODE_W, H = NODE_H;
  const level = new Map<string, number>([[def.initialStage, 0]]);
  const queue = [def.initialStage];
  while (queue.length) {
    const cur = queue.shift() as string;
    for (const t of def.transitions) if (t.from?.includes(cur) && !level.has(t.to)) { level.set(t.to, (level.get(cur) as number) + 1); queue.push(t.to); }
  }
  const maxLevel = Math.max(0, ...level.values());
  const cols = new Map<number, Stage[]>();
  for (const s of def.stages) {
    const l = level.get(s.key) ?? (s.category === 'done' || s.category === 'cancelled' ? maxLevel : maxLevel + 1);
    if (!cols.has(l)) cols.set(l, []);
    (cols.get(l) as Stage[]).push(s);
  }
  const perRow = Math.max(2, Math.floor(((width || window.innerWidth - 650) - 30 + 110) / (W + 110)));
  const tallest = Math.max(1, ...[...cols.values()].map((list) => list.length));
  const band = tallest * (H + 44) + 50;
  const out = new Map<string, { x: number; y: number }>();
  for (const [l, list] of cols) {
    const col = l % perRow, row = Math.floor(l / perRow);
    list.forEach((s, i) => out.set(s.key, { x: 30 + col * (W + 110), y: 40 + row * band + i * (H + 44) }));
  }
  return out;
}
