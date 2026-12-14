<script setup lang="ts">
// The secret notice: each item shown once with a Copy button. The secret is never shown again, so the dialog says so and
// only closes on purpose (Escape does not throw it away by accident).
import AppDialog from '@/shared/components/AppDialog.vue';
import CopyRow from './CopyRow.vue';

export interface SecretItem { label: string; value: string; copyLabel: string }

defineProps<{ title: string; intro?: string; items: SecretItem[] }>();
const emit = defineEmits<{ done: [] }>();
</script>

<template>
  <AppDialog class="ops-dialog wide secret-dialog" open :title="title" @cancel.prevent @close="emit('done')">
    <div class="ops-form">
      <p class="secret-warning">Copy the secret now. It is shown only this once; if it is lost, issue a new one.</p>
      <p v-if="intro" class="muted small">{{ intro }}</p>
      <CopyRow v-for="i in items" :key="i.label" :label="i.label" :value="i.value" :copy-label="i.copyLabel" />
      <menu class="actions"><button type="button" class="primary" @click="emit('done')">I have saved the secret</button></menu>
    </div>
  </AppDialog>
</template>
