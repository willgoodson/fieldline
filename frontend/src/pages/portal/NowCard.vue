<script setup lang="ts">
// The "Now" card: the single next thing to do on this job, and how far along the job is.
import { ref } from 'vue';
import type { NowAction, NowStep } from './flow';

const props = defineProps<{ step: NowStep; run: (action: NowAction) => Promise<unknown> | void }>();
const busy = ref(false);

async function go() {
  busy.value = true;
  try { await props.run(props.step.action); } finally { busy.value = false; }
}
</script>

<template>
  <section class="now-card" aria-labelledby="now-title">
    <h3 id="now-title">Now</h3>
    <button v-if="step.action.type !== 'none'" type="button" class="primary big now-button" :disabled="busy" @click="go">{{ step.label }}</button>
    <p v-else class="now-idle">{{ step.label }}</p>
    <p v-if="step.hint" class="now-hint">{{ step.hint }}</p>
    <ol v-if="step.phases.length > 1" class="phases" aria-label="Progress on this job">
      <li v-for="p in step.phases" :key="p.label" :class="p.done ? 'done' : p.now ? 'now' : ''" :aria-current="p.now ? 'step' : undefined">{{ p.done ? `✓ ${p.label}` : p.label }}</li>
    </ol>
  </section>
</template>
