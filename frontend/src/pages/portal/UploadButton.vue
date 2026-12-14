<script setup lang="ts">
// A big button that opens the camera (photos) or the file picker, then uploads what was chosen.
import { ref } from 'vue';
import { IMAGE_OR_DOC, uploadFile } from './actions';
import { openJob } from './store';

const props = defineProps<{ job: { id: string; number: string }; kind: string; tag?: string; label: string; primary?: boolean; camera?: boolean }>();
const busy = ref(false);
const input = ref<HTMLInputElement | null>(null);

async function chosen() {
  const files = [...(input.value?.files ?? [])];
  if (!files.length) return;
  busy.value = true;
  for (const f of files) await uploadFile(props.job, f, props.kind, props.tag ?? '');
  if (input.value) input.value.value = '';
  busy.value = false;
  await openJob(props.job.id);
}
</script>

<template>
  <label class="btn big" :class="{ primary, busy }">
    {{ label }}
    <input
      ref="input" type="file" class="sr-only" :aria-label="label" :multiple="!camera" :accept="camera ? 'image/*' : IMAGE_OR_DOC"
      :capture="camera ? 'environment' : undefined" @change="chosen"
    >
  </label>
</template>
