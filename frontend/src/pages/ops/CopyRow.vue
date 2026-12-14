<script setup lang="ts">
import { copyText } from '@/shared/clipboard';
import { toast } from '@/shared/toast';

const props = defineProps<{ label: string; value: string; copyLabel: string }>();

async function copy() {
  if (await copyText(props.value)) toast(`${props.label} copied.`);
  else toast('Could not copy. Select the text and copy it instead.', 'err');
}
</script>

<template>
  <div class="copy-row">
    <span class="muted small">{{ label }}</span>
    <code class="copy-value">{{ value }}</code>
    <button type="button" class="small" @click="copy">{{ copyLabel }}</button>
  </div>
</template>
