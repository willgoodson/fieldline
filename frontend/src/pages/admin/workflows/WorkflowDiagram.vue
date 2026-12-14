<script setup lang="ts">
// A workflow as a stage diagram (read-only): stages in columns by distance from the start, transitions as arrows.
// `compact` is the small preview beside the JSON editor.
import { computed, useId } from 'vue';
import { humanize } from '@/shared/format';
import { layout } from './layout';
import type { Definition } from './types';

const props = defineProps<{ def: Definition | null; compact?: boolean; selected?: string | null }>();
const emit = defineEmits<{ select: [key: string] }>();
const markerId = `arrow-${useId()}`;

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const geo = computed(() => {
  const def = props.def;
  if (!def?.stages?.length) return null;
  const compact = !!props.compact;
  const W = compact ? 120 : 160, H = compact ? 38 : 48, GX = compact ? 40 : 150, GY = compact ? 22 : 34, PAD = 20;
  const { level, columns } = layout(def);
  const pos = new Map<string, { x: number; y: number }>();
  let maxRows = 0;
  for (const [l, stages] of columns) {
    stages.forEach((s, i) => pos.set(s.key, { x: PAD + l * (W + GX), y: PAD + i * (H + GY) }));
    maxRows = Math.max(maxRows, stages.length);
  }
  const width = PAD * 2 + (Math.max(...columns.keys()) + 1) * (W + GX) - GX;
  const height = PAD * 2 + maxRows * (H + GY) - GY + 50;
  const edges: { d: string; back: boolean; title: string; lx: number; ly: number; text: string }[] = [];
  const seenPairs = new Map<string, number>();
  for (const t of def.transitions) {
    for (const f of t.from) {
      const a = pos.get(f);
      const b = pos.get(t.to);
      if (f === '*' || !a || !b) continue;
      const pair = `${f}>${t.to}`;
      const n = seenPairs.get(pair) ?? 0;
      seenPairs.set(pair, n + 1);
      const forward = (level.get(t.to) as number) > (level.get(f) as number);
      let d: string, lx: number, ly: number;
      if (forward) {
        const x1 = a.x + W, y1 = a.y + H / 2 + n * 6, x2 = b.x, y2 = b.y + H / 2 + n * 6;
        const mx = (x1 + x2) / 2;
        d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
        lx = mx; ly = (y1 + y2) / 2 - 4;
      } else {
        const x1 = a.x + W / 2 + 10, y1 = a.y + H, x2 = b.x + W / 2 - 10, y2 = b.y + H;
        const dip = Math.max(y1, y2) + 26 + n * 12 + Math.abs(x1 - x2) * 0.08;
        d = `M${x1},${y1} C${x1},${dip} ${x2},${dip} ${x2},${y2}`;
        lx = (x1 + x2) / 2; ly = dip - 4;
      }
      edges.push({ d, back: !forward, title: `${t.name} (${t.key})`, lx, ly, text: forward ? trunc(t.name, 26) : t.name });
    }
  }
  const nodes = def.stages.map((s) => {
    const p = pos.get(s.key) as { x: number; y: number };
    return {
      s, x: p.x, y: p.y,
      name: trunc(s.name ?? '', compact ? 16 : 22),
      sub: [s.department ? humanize(s.department) : s.category, s.slaHours ? `SLA ${s.slaHours}h` : ''].filter(Boolean).join(' · '),
      title: `${s.name} (${s.key}) · ${s.category}${s.department ? ` · ${s.department}` : ''}`,
    };
  });
  return { W, H, width, height, edges, nodes, compact };
});
</script>

<template>
  <div class="diagram" :class="{ small: compact }">
    <svg v-if="geo" :width="geo.width" :height="geo.height" :viewBox="`0 0 ${geo.width} ${geo.height}`" role="img" aria-label="Workflow diagram">
      <defs>
        <marker :id="markerId" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" style="fill: var(--muted-2)" /></marker>
      </defs>
      <g>
        <path v-for="(e, i) in geo.edges" :key="i" :d="e.d" class="edge" :class="{ back: e.back }" :marker-end="`url(#${markerId})`"><title>{{ e.title }}</title></path>
      </g>
      <g
        v-for="n in geo.nodes" :key="n.s.key" class="node" :class="[`cat-${n.s.category}`, { initial: n.s.key === def?.initialStage, selected: selected === n.s.key }]"
        :transform="`translate(${n.x},${n.y})`" tabindex="0" @click="emit('select', n.s.key)" @keydown.enter="emit('select', n.s.key)"
      >
        <rect :width="geo.W" :height="geo.H" rx="8" />
        <text x="10" :y="geo.compact ? 16 : 20">{{ n.name }}</text>
        <text x="10" :y="geo.compact ? 30 : 37" class="dept">{{ n.sub }}</text>
        <title>{{ n.title }}</title>
      </g>
      <g>
        <text v-for="(e, i) in geo.edges" :key="i" :x="e.lx" :y="e.ly" text-anchor="middle" class="edge-label">{{ e.text }}</text>
      </g>
    </svg>
  </div>
</template>
