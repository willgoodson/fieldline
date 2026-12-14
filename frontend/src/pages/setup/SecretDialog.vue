<script setup lang="ts">
// A new client's sign-in details. The secret is shown only this once, so the dialog closes on purpose only (Done).
import AppDialog from '@/shared/components/AppDialog.vue';
import { copyText } from '@/shared/clipboard';
import { toast } from '@/shared/toast';

const props = defineProps<{ name: string; clientId: string; secret: string }>();
const emit = defineEmits<{ done: [] }>();

async function copy() {
  await copyText(`Client ID: ${props.clientId}\nSecret: ${props.secret}`);
  toast('Copied');
}
</script>

<template>
  <AppDialog id="secret-dialog" class="setup-dialog" open :title="`Sign-in details for ${name}`" @close="emit('done')">
    <p>Give these to the person. <strong>The secret is shown only this once.</strong> If it's lost, reset it.</p>
    <dl class="kv">
      <dt>Client ID</dt><dd><code id="secret-id">{{ clientId }}</code></dd>
      <dt>Secret</dt><dd><code id="secret-value">{{ secret }}</code></dd>
    </dl>
    <menu>
      <button id="copy-secret" type="button" @click="copy">Copy both</button>
      <button id="close-secret" type="button" class="primary" @click="emit('done')">Close</button>
    </menu>
  </AppDialog>
</template>
