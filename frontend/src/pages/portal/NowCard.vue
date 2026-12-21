<script setup lang="ts">
// The "Now" card: the single next thing to do on this job, and how far along the job is.
import { computed, ref } from 'vue';
import type { NowAction, NowStep } from './flow';

const props = defineProps<{ step: NowStep; run: (action: NowAction) => Promise<unknown> | void }>();
const busy = ref(false);

async function go() {
  busy.value = true;
  try { await props.run(props.step.action); } finally { busy.value = false; }
}

// "Step 2 of 5", and what comes after this one, under a segmented bar.
const progress = computed(() => {
  const ps = props.step.phases;
  if (ps.length < 2) return null;
  // The step number only moves when work is done, so it counts finished phases.
  const done = ps.filter((p) => p.done).length;
  const at = Math.min(done + 1, ps.length);
  const then = ps.slice(Math.max(ps.findIndex((p) => p.now), -1) + 1).find((p) => !p.done)?.label;
  return { text: `Step ${at} of ${ps.length}`, then: then ? `then ${then}` : 'last step' };
});
</script>

<template>
  <section class="now-card" aria-labelledby="now-title">
    <h3 id="now-title">Next step</h3>
    <button v-if="step.action.type !== 'none'" type="button" class="primary big now-button" :disabled="busy" :aria-busy="busy" @click="go">{{ busy && step.action.type !== 'file' ? 'Working…' : step.label }}</button>
    <p v-else class="now-idle">{{ step.label }}</p>
    <p v-if="step.hint" class="now-hint">{{ step.hint }}</p>
    <template v-if="progress">
      <ol class="phases" aria-label="Progress on this job">
        <li v-for="p in step.phases" :key="p.label" :class="p.done ? 'done' : p.now ? 'now' : ''" :aria-current="p.now ? 'step' : undefined">
          <span class="visually-hidden">{{ p.done ? `Done: ${p.label}` : p.now ? `Now: ${p.label}` : p.label }}</span>
        </li>
      </ol>
      <p class="phase-caption" aria-hidden="true"><strong>{{ progress.text }}</strong> · {{ progress.then }}</p>
    </template>
  </section>
</template>
