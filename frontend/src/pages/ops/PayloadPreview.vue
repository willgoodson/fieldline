<script setup lang="ts">
// Renders what the form would send, for the newest matching event, without sending it (POST /webhooks/preview).
import { ref } from 'vue';
import { api, type Answer, type Body } from '@/shared/api';
import { describeError } from '@/shared/problem';
import { pretty } from './config';

type Preview = Answer<'/webhooks/preview', 'post'>;

const props = defineProps<{ build: () => Body<'/webhooks/preview', 'post'> }>();
const result = ref<Preview | null>(null);
const error = ref('');
const busy = ref(false);

async function run() {
  busy.value = true;
  error.value = '';
  try {
    result.value = (await api.post('/webhooks/preview', { body: props.build() })).data;
  } catch (err) {
    result.value = null;
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="payload-preview">
    <button type="button" class="small" :disabled="busy" @click="run">{{ busy ? 'Rendering…' : 'Preview payload' }}</button>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-else-if="result" role="status">
      <p class="muted small">
        For <code>{{ result.eventType }}</code>{{ result.sample ? ' (a made-up example: no matching event yet)' : ', the newest matching event' }}.
      </p>
      <p v-if="result.error" class="error">{{ result.error }}</p>
      <p v-else-if="result.skipped" class="muted small">This transform skips that event: nothing would be sent.</p>
      <template v-else>
        <p v-if="result.subject" class="small"><strong>Subject:</strong> {{ result.subject }}</p>
        <p v-if="Object.keys(result.headers).length" class="muted small">Headers: <code>{{ Object.entries(result.headers).map(([k, v]) => `${k}: ${v}`).join(' · ') }}</code></p>
        <pre class="json">{{ pretty(result.payload) }}</pre>
      </template>
    </div>
  </div>
</template>
