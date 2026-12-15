<script setup lang="ts">
// A row of tabs (role="tab", aria-selected) for the config pages (Setup, Operations, Workflows). The parent owns what each
// tab shows; the selected key is the v-model.
// Keyboard (WAI-ARIA tabs, automatic activation): Tab reaches only the selected tab (roving tabindex); Left/Right move
// to the previous or next tab and wrap, Home and End go to the first and last. Moving selects the tab.
import { computed, nextTick, ref } from 'vue';

export interface TabItem { key: string; label: string; count?: string; hidden?: boolean }

const props = defineProps<{ tabs: TabItem[]; label?: string }>();
const model = defineModel<string>({ required: true });
const list = ref<HTMLElement | null>(null);

const visible = computed(() => props.tabs.filter((t) => !t.hidden));
// The tab Tab lands on: the selected one, or the first if the selection is hidden or unknown.
const focusKey = computed(() => (visible.value.some((t) => t.key === model.value) ? model.value : visible.value[0]?.key));

async function onKey(e: KeyboardEvent) {
  const keys = visible.value.map((t) => t.key);
  if (!keys.length) return;
  const at = Math.max(0, keys.indexOf((e.target as HTMLElement).dataset.tab ?? ''));
  let next: number;
  switch (e.key) {
    case 'ArrowRight': next = (at + 1) % keys.length; break;
    case 'ArrowLeft': next = (at - 1 + keys.length) % keys.length; break;
    case 'Home': next = 0; break;
    case 'End': next = keys.length - 1; break;
    default: return;
  }
  e.preventDefault();
  model.value = keys[next]!;
  await nextTick();
  list.value?.querySelector<HTMLElement>(`[role="tab"][data-tab="${CSS.escape(keys[next]!)}"]`)?.focus();
}
</script>

<template>
  <div ref="list" class="tabs" role="tablist" :aria-label="label" @keydown="onKey">
    <template v-for="t in tabs" :key="t.key">
      <button v-if="!t.hidden" type="button" role="tab" :data-tab="t.key" :aria-selected="model === t.key"
        :tabindex="t.key === focusKey ? 0 : -1" @click="model = t.key">
        {{ t.label }}<template v-if="t.count !== undefined"> <span class="count">{{ t.count }}</span></template>
      </button>
    </template>
  </div>
</template>
