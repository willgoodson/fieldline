<script setup lang="ts">
// Event types as a text box that takes anything valid, plus checkboxes for every known type and prefix, kept in step.
import { computed } from 'vue';
import { humanize } from '@/shared/format';
import { EVENT_GROUPS, readEventTypes } from './eventTypes';

const text = defineModel<string>({ required: true });
const current = computed(() => new Set(readEventTypes(text.value)));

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
</script>

<template>
  <div class="event-field">
    <label>Event types
      <input v-model="text" name="eventTypes" required spellcheck="false" autocomplete="off" placeholder="job.*, task.completed">
      <span class="muted small">Exact types or prefixes, separated by commas: job.* matches every job event, * matches everything.</span>
    </label>
    <details class="event-picker">
      <summary>Pick from the list</summary>
      <div class="event-all">
        <label class="inline check"><input type="checkbox" value="*" :checked="checked('*')" @change="toggle('*', ($event.target as HTMLInputElement).checked)">Every event (*)</label>
      </div>
      <div class="event-groups">
        <fieldset v-for="[g, types] in EVENT_GROUPS" :key="g">
          <legend>
            <label class="inline check">
              <input type="checkbox" :value="`${g}.*`" :checked="checked(`${g}.*`)" :disabled="implied(`${g}.*`)" @change="toggle(`${g}.*`, ($event.target as HTMLInputElement).checked)">
              <strong>All {{ humanize(g) }} events</strong>
            </label>
          </legend>
          <label v-for="t in types" :key="t" class="inline check">
            <input type="checkbox" :value="t" :checked="checked(t)" :disabled="implied(t)" @change="toggle(t, ($event.target as HTMLInputElement).checked)"><code>{{ t }}</code>
          </label>
        </fieldset>
      </div>
    </details>
  </div>
</template>
