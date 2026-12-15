<script setup lang="ts">
// One step of a message type: the settings that matter on show, the rest under "More options".
import { computed, inject, ref } from 'vue';
import StepSetting from './StepSetting.vue';
import { PROBLEMS, problemsAt, type OpSpec, type StepCfg } from './mapping';

const props = defineProps<{ spec: OpSpec | null; path: string; index: number; count: number }>();
const step = defineModel<StepCfg>({ required: true });
const emit = defineEmits<{ move: [delta: number]; remove: [] }>();
const all = inject(PROBLEMS, ref([]));

const fields = props.spec?.fields ?? [];
const has = (name: string) => step.value[name] !== undefined && step.value[name] !== '' && step.value[name] !== null;
// Decided once, so a field does not jump away while it is being filled in.
const shown = new Set(fields.filter((f) => f.name !== 'when' && f.name !== 'as' && (f.required || has(f.name))).map((f) => f.name));
const main = fields.filter((f) => shown.has(f.name));
const more = fields.filter((f) => !shown.has(f.name));
const moreOpen = more.some((f) => has(f.name));
const errors = computed(() => [...problemsAt(all.value, `${props.path}/op`), ...problemsAt(all.value, props.path)]);
</script>

<template>
  <li class="step">
    <div class="step-head">
      <span class="step-title"><span class="step-no">Step {{ index + 1 }}</span> {{ spec?.label ?? step.op }}</span>
      <span class="step-actions">
        <button type="button" class="small" :disabled="index === 0" :aria-label="`Move step ${index + 1} up`" @click="emit('move', -1)">Up</button>
        <button type="button" class="small" :disabled="index === count - 1" :aria-label="`Move step ${index + 1} down`" @click="emit('move', 1)">Down</button>
        <button type="button" class="small danger" :aria-label="`Remove step ${index + 1}`" @click="emit('remove')">Remove</button>
      </span>
    </div>
    <p v-for="e in errors" :key="e" class="error small">{{ e }}</p>
    <p v-if="!spec" class="error small">This operation ("{{ step.op }}") is unknown. Remove the step.</p>
    <div v-if="main.length" class="step-fields">
      <StepSetting v-for="f in main" :key="f.name" v-model="step" :field="f" :path="path" />
    </div>
    <details v-if="more.length" class="step-more" :open="moreOpen">
      <summary>More options</summary>
      <div class="step-fields">
        <StepSetting v-for="f in more" :key="f.name" v-model="step" :field="f" :path="path" />
      </div>
    </details>
  </li>
</template>
