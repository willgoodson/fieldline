<script setup lang="ts">
// Event types as a text box that takes anything valid, plus a filterable list of every known type, grouped by what
// it is about, kept in step with the text.
import { computed, ref } from 'vue';
import { cap, humanize } from '@/shared/format';
import { EVENT_GROUPS, readEventTypes } from './eventTypes';

const props = defineProps<{ error?: string; uid?: string }>();
const text = defineModel<string>({ required: true });
const current = computed(() => new Set(readEventTypes(text.value)));
const filter = ref('');

/** A type covered by a checked prefix (or by *) is implied: shown ticked and locked. */
function implied(value: string): boolean {
  if (value === '*') return false;
  const prefix = value.endsWith('.*') ? null : `${value.split('.')[0]}.*`;
  return current.value.has('*') || (!!prefix && current.value.has(prefix));
}
const checked = (value: string) => current.value.has(value) || implied(value);

function toggle(value: string, on: boolean) {
  const next = readEventTypes(text.value).filter((t) => t !== value);
  if (on) next.push(value);
  text.value = next.join(', ');
}

/** "job.stage_changed" → "Stage changed" (the group says it is a job). */
const label = (t: string) => cap(humanize(t.split('.').slice(1).join(' ')));
const groupLabel = (g: string) => cap(humanize(g));
const groups = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return EVENT_GROUPS
    .map(([g, types]) => ({ g, types: q ? types.filter((t) => t.includes(q) || label(t).toLowerCase().includes(q) || groupLabel(g).toLowerCase().includes(q)) : types }))
    .filter((x) => x.types.length);
});
const errId = computed(() => (props.uid ? `${props.uid}-eventTypes-err` : undefined));
const hintId = computed(() => (props.uid ? `${props.uid}-eventTypes-hint` : undefined));
</script>

<template>
  <div class="event-field">
    <label>Event types
      <input
        v-model="text" name="eventTypes" spellcheck="false" autocomplete="off" placeholder="job.*, task.completed"
        :aria-invalid="error ? 'true' : undefined" :aria-describedby="error ? errId : hintId"
      >
      <span v-if="error" :id="errId" class="field-error">{{ error }}</span>
      <span v-else :id="hintId" class="field-hint">Exact types or prefixes, separated by commas: job.* matches every job event, * matches everything.</span>
    </label>
    <details class="event-picker">
      <summary>Pick from the list</summary>
      <div class="event-tools">
        <input v-model="filter" type="search" aria-label="Filter event types" placeholder="Filter, e.g. hold or completed" autocomplete="off">
        <label class="inline check"><input type="checkbox" value="*" :checked="checked('*')" @change="toggle('*', ($event.target as HTMLInputElement).checked)">Every event (*)</label>
      </div>
      <div class="event-groups">
        <fieldset v-for="{ g, types } in groups" :key="g">
          <legend>
            <label class="inline check">
              <input type="checkbox" :value="`${g}.*`" :checked="checked(`${g}.*`)" :disabled="implied(`${g}.*`)" @change="toggle(`${g}.*`, ($event.target as HTMLInputElement).checked)">
              <strong>{{ groupLabel(g) }}: all</strong>
            </label>
          </legend>
          <label v-for="t in types" :key="t" class="inline check" :title="t">
            <input type="checkbox" :value="t" :checked="checked(t)" :disabled="implied(t)" @change="toggle(t, ($event.target as HTMLInputElement).checked)">
            <span>{{ label(t) }} <code class="event-key">{{ t }}</code></span>
          </label>
        </fieldset>
        <p v-if="!groups.length" class="empty">No event type matches "{{ filter }}".</p>
      </div>
    </details>
  </div>
</template>
