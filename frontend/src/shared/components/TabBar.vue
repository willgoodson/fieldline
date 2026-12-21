<script setup lang="ts">
// A row of tabs (role="tab", aria-selected) for the config pages (Setup, Operations, Workflows). The parent owns what each
// tab shows; the selected key is the v-model.
// Keyboard (WAI-ARIA tabs, automatic activation): Tab reaches only the selected tab (roving tabindex); Left/Right move
// to the previous or next tab and wrap, Home and End go to the first and last. Moving selects the tab.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

export interface TabItem { key: string; label: string; count?: string; hidden?: boolean }

const props = defineProps<{ tabs: TabItem[]; label?: string }>();
const model = defineModel<string>({ required: true });
const list = ref<HTMLElement | null>(null);

const visible = computed(() => props.tabs.filter((t) => !t.hidden));
// The tab Tab lands on: the selected one, or the first if the selection is hidden or unknown.
const focusKey = computed(() => (visible.value.some((t) => t.key === model.value) ? model.value : visible.value[0]?.key));

// When the tabs don't fit they scroll sideways. A fade on the edge that has more tabs behind it says so (and goes away
// at the end), and the selected tab is kept in view.
const more = ref({ start: false, end: false });
function measure() {
  const el = list.value;
  if (!el) return;
  more.value = { start: el.scrollLeft > 4, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 };
}
function reveal() {
  const el = list.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
  measure();
}
let ro: ResizeObserver | undefined;
onMounted(() => {
  measure();
  if (typeof ResizeObserver !== 'undefined' && list.value) { ro = new ResizeObserver(measure); ro.observe(list.value); }
});
onBeforeUnmount(() => ro?.disconnect());
watch(() => [model.value, props.tabs], () => nextTick(reveal), { deep: true });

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
  <div ref="list" class="tabs" :class="{ 'more-start': more.start, 'more-end': more.end }" role="tablist" :aria-label="label" @keydown="onKey" @scroll.passive="measure">
    <template v-for="t in tabs" :key="t.key">
      <button v-if="!t.hidden" type="button" role="tab" :data-tab="t.key" :aria-selected="model === t.key"
        :tabindex="t.key === focusKey ? 0 : -1" @click="model = t.key">
        {{ t.label }}<template v-if="t.count !== undefined"> <span class="count">{{ t.count }}</span></template>
      </button>
    </template>
  </div>
</template>
