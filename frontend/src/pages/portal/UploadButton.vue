<script setup lang="ts">
// A big button that opens the camera (photos) or the file picker, then uploads what was chosen. While it works the
// button says so ("Uploading 1 of 3…"); each file then gets its own toast (uploaded, or saved on the phone for later).
import { ref } from 'vue';
import { IMAGE_OR_DOC, uploadFile } from './actions';
import { openJob } from './store';

const props = defineProps<{ job: { id: string; number: string }; kind: string; tag?: string; label: string; primary?: boolean; camera?: boolean }>();
const busy = ref('');
const input = ref<HTMLInputElement | null>(null);

async function chosen() {
  const files = [...(input.value?.files ?? [])];
  if (!files.length) return;
  try {
    for (const [i, f] of files.entries()) {
      busy.value = files.length > 1 ? `Uploading ${i + 1} of ${files.length}…` : 'Uploading…';
      await uploadFile(props.job, f, props.kind, props.tag ?? '');
    }
  } finally {
    if (input.value) input.value.value = '';
    busy.value = '';
  }
  await openJob(props.job.id, { quiet: true });
}
</script>

<template>
  <label class="btn big" :class="{ primary, busy: !!busy }" :aria-busy="!!busy">
    {{ busy || label }}
    <input
      ref="input" type="file" class="visually-hidden" :aria-label="label" :multiple="!camera" :accept="camera ? 'image/*' : IMAGE_OR_DOC"
      :capture="camera ? 'environment' : undefined" :disabled="!!busy" @change="chosen"
    >
  </label>
</template>
