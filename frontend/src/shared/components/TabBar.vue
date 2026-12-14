<script setup lang="ts">
// A row of tabs (role="tab", aria-selected) for the config pages (Setup, Operations, Workflows). The parent owns what each
// tab shows; the selected key is the v-model.
export interface TabItem { key: string; label: string; count?: string; hidden?: boolean }

defineProps<{ tabs: TabItem[]; label?: string }>();
const model = defineModel<string>({ required: true });
</script>

<template>
  <div class="tabs" role="tablist" :aria-label="label">
    <template v-for="t in tabs" :key="t.key">
      <button v-if="!t.hidden" type="button" role="tab" :data-tab="t.key" :aria-selected="model === t.key" @click="model = t.key">
        {{ t.label }}<template v-if="t.count !== undefined"> <span class="count">{{ t.count }}</span></template>
      </button>
    </template>
  </div>
</template>
