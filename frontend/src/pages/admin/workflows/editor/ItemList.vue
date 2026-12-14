<script setup lang="ts">
// A reorderable list of guards or actions stored at owner[prop] (a transition's guards or actions, or the workflow's onCreate).
import { ref } from 'vue';
import { ACTIONS, GUARDS } from '../catalog';
import { idOf } from '../../identity';
import { actionText, guardText } from '../text';
import type { Item, Lookups } from '../types';
import ChildrenForm from './ChildrenForm.vue';
import ItemFields from './ItemFields.vue';
import NotifyForm from './NotifyForm.vue';

const props = defineProps<{ owner: Record<string, unknown>; prop: string; kind: 'guard' | 'action'; lookups: Lookups }>();

const catalog = props.kind === 'guard' ? GUARDS : ACTIONS;
const openIdx = ref(-1);
const arr = (): Item[] => (props.owner[props.prop] as Item[] | undefined) ?? [];

const titleOf = (item: Item): string => {
  try { return props.kind === 'guard' ? guardText(item) : actionText(item, props.lookups); } catch { return catalog[item.type]?.label ?? item.type; }
};

function move(i: number, d: number) {
  const a = arr();
  const j = i + d;
  if (j < 0 || j >= a.length) return;
  [a[i], a[j]] = [a[j]!, a[i]!];
  openIdx.value = j;
}
function remove(i: number) {
  const a = arr();
  a.splice(i, 1);
  if (!a.length) delete props.owner[props.prop];
}
function add(e: Event) {
  const sel = e.target as HTMLSelectElement;
  if (!sel.value) return;
  const list = ((props.owner[props.prop] ??= []) as Item[]);
  list.push((catalog[sel.value] as NonNullable<(typeof catalog)[string]>).make(props.lookups));
  openIdx.value = list.length - 1;
  sel.value = '';
}
</script>

<template>
  <div class="ve-list">
    <details v-for="(item, i) in arr()" :key="idOf(item)" class="ve-item" :open="i === openIdx">
      <summary>
        <span class="ve-item-title">{{ titleOf(item) }}</span>
        <span class="ve-item-btns">
          <button type="button" class="small" title="Move up" aria-label="Move up" :disabled="i === 0" @click.prevent.stop="move(i, -1)">↑</button>
          <button type="button" class="small" title="Move down" aria-label="Move down" :disabled="i === arr().length - 1" @click.prevent.stop="move(i, 1)">↓</button>
          <button type="button" class="small" title="Remove" aria-label="Remove" @click.prevent.stop="remove(i)">✕</button>
        </span>
      </summary>
      <div class="ve-item-body">
        <p v-if="!catalog[item.type]" class="small muted">Unknown type. Edit it in the JSON view.</p>
        <NotifyForm v-else-if="catalog[item.type]?.custom === 'notify'" :item="item" :lookups="lookups" />
        <ChildrenForm v-else-if="catalog[item.type]?.custom === 'children'" :item="item" :lookups="lookups" />
        <template v-else>
          <ItemFields :item="item" :fields="catalog[item.type]?.fields ?? []" :lookups="lookups" />
          <p v-if="!catalog[item.type]?.fields?.length" class="small muted">No settings.</p>
        </template>
      </div>
    </details>
    <p v-if="!arr().length" class="small muted ve-none">{{ kind === 'guard' ? 'No rules: anyone allowed by role can do this.' : 'No workflow actions.' }}</p>
    <select :aria-label="kind === 'guard' ? 'Add a rule' : 'Add a workflow action'" @change="add">
      <option value="">{{ kind === 'guard' ? '+ Add a rule…' : '+ Add a workflow action…' }}</option>
      <option v-for="(s, t) in catalog" :key="t" :value="t">{{ s.label }}</option>
    </select>
  </div>
</template>
