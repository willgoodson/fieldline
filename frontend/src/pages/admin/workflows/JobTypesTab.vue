<script setup lang="ts">
import { computed } from 'vue';
import type { JobType } from '@/shared/reference';
import { humanize } from '@/shared/format';

const props = defineProps<{ jobTypes: JobType[]; workflowKey: string; /** the workflow is retired or not published: no new job types */ locked: boolean }>();
const emit = defineEmits<{ add: []; edit: [t: JobType]; toggle: [t: JobType]; remove: [t: JobType] }>();
const mine = computed(() => props.jobTypes.filter((t) => t.workflowKey === props.workflowKey));
defineExpose({ count: () => mine.value.length });
</script>

<template>
  <div>
    <p class="muted small">Job types are what dispatchers and integrations pick when they create a job. Each one runs on a workflow.</p>
    <div class="table-wrap"><table class="grid">
      <thead><tr><th>Job type</th><th>Default priority</th><th>Status</th><th /></tr></thead>
      <tbody id="job-types-table">
        <tr v-for="t in mine" :key="t.key">
          <td><strong>{{ t.name }}</strong><div class="muted small">{{ [t.key, t.description].filter(Boolean).join(' · ') }}</div></td>
          <td>{{ humanize(t.defaultPriority) }}</td>
          <td><template v-if="t.active">In use</template><span v-else class="bad">Switched off</span></td>
          <td class="row-actions">
            <button type="button" class="small" @click="emit('edit', t)">Edit job type…</button>
            <button type="button" class="small" :class="{ danger: t.active }" :disabled="!t.active && locked" @click="emit('toggle', t)">{{ t.active ? 'Switch off job type…' : 'Switch on job type' }}</button>
            <button type="button" class="small danger" @click="emit('remove', t)">Delete job type…</button>
          </td>
        </tr>
        <tr v-if="!mine.length"><td colspan="4" class="empty">No job type uses this workflow yet, so no jobs can be created on it. Add one below.</td></tr>
      </tbody>
    </table></div>
    <menu class="actions">
      <button id="add-job-type" type="button" class="primary" :disabled="locked" :title="locked ? 'Publish or restore this workflow before adding job types to it' : ''" @click="emit('add')">Add job type…</button>
    </menu>
  </div>
</template>
