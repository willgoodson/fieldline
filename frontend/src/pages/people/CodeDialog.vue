<script setup lang="ts">
// A one-time sign-in code and its link, shown once.
import AppDialog from '@/shared/components/AppDialog.vue';
import { copyText } from '@/shared/clipboard';
import { fmtDateTime } from '@/shared/format';
import { toast } from '@/shared/toast';

defineProps<{ name: string; code: string; link: string; expiresAt: string }>();
const emit = defineEmits<{ done: [] }>();

async function copy(text: string) {
  await copyText(text);
  toast('Copied');
}
</script>

<template>
  <AppDialog id="code-dialog" class="setup-dialog" open :title="`Sign-in code for ${name}`" @close="emit('done')">
    <p>Send the person this link, or read them the code. <strong>It is shown only this once</strong>, works once, and expires {{ fmtDateTime(expiresAt) }}. Making a new code cancels this one.</p>
    <p id="code-value" class="signin-code">{{ code }}</p>
    <dl class="kv code-link-row"><dt>Link</dt><dd><code id="code-link">{{ link }}</code></dd></dl>
    <menu>
      <button id="copy-code-link" type="button" @click="copy(link)">Copy link</button>
      <button id="copy-code" type="button" @click="copy(code)">Copy code</button>
      <button id="close-code" type="button" class="primary" @click="emit('done')">Close</button>
    </menu>
  </AppDialog>
</template>
