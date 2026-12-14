<script setup lang="ts">
// "Publish this draft?": what changes compared with the latest published version.
import AppDialog from '@/shared/components/AppDialog.vue';
import type { DefDiff, ListDiff } from './diff';

defineProps<{ diff: DefDiff | null; latest: number | undefined }>();
const emit = defineEmits<{ cancel: []; publish: [] }>();

const rows = (d: ListDiff) => d.added.length + d.removed.length + d.changed.length;
</script>

<template>
  <AppDialog id="publish-dialog" class="publish-dialog" open title="Publish this draft?" @close="emit('cancel')">
    <p class="muted small">New jobs will use it immediately. Jobs already running keep their version.</p>
    <div id="publish-diff" class="diff">
      <p v-if="!diff" class="muted">This is the first published version, so there is nothing to compare against.</p>
      <template v-else>
        <p class="muted small">Compared with published v{{ latest }}.</p>
        <div v-for="[title, d] in ([['Stages', diff.stages], ['Transitions', diff.transitions]] as [string, ListDiff][])" :key="title">
          <h4>{{ title }}</h4>
          <ul v-if="rows(d)">
            <li v-for="x in d.added" :key="`a${x.key}`" class="diff-add">Added: {{ x.name }} <code>{{ x.key }}</code></li>
            <li v-for="x in d.removed" :key="`r${x.key}`" class="diff-del">Removed: {{ x.name }} <code>{{ x.key }}</code></li>
            <li v-for="x in d.changed" :key="`c${x.key}`" class="diff-chg">Changed: {{ x.name }} <code>{{ x.key }}</code> ({{ x.fields.join(', ') }})</li>
          </ul>
          <p v-else class="muted small">No changes.</p>
        </div>
        <div v-if="diff.topChanged.length"><h4>Other</h4><ul><li v-for="t in diff.topChanged" :key="t" class="diff-chg">{{ t }}</li></ul></div>
      </template>
    </div>
    <menu class="actions">
      <button type="button" @click="emit('cancel')">Cancel</button>
      <button type="button" class="primary" @click="emit('publish')">Publish workflow</button>
    </menu>
  </AppDialog>
</template>
