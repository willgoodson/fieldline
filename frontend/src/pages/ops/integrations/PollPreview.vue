<script setup lang="ts">
// "Test a message" for an integration that checks a URL: fetch the URL once and show what each item would do, as a
// dry run. Nothing is saved, changed or logged. An item can be opened in the message test below for the full steps.
import { ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import ProblemAlert from '@/shared/components/ProblemAlert.vue';
import type { MappingConfig } from './mapping';

type Preview = Answer<'/integrations/{key}/poll-preview', 'post'>;
type Item = Preview['items'][number];

const props = defineProps<{ integKey: string; draft: MappingConfig | null }>();
const emit = defineEmits<{ use: [message: unknown] }>();

const out = ref<Preview | null>(null);
const error = ref<unknown>(null);
const busy = ref(false);

async function fetchItems() {
  busy.value = true;
  error.value = null;
  try {
    const body = props.draft ? { config: props.draft as unknown as Record<string, unknown> } : {};
    out.value = (await api.post('/integrations/{key}/poll-preview', { path: { key: props.integKey }, body })).data;
  } catch (err) {
    out.value = null;
    error.value = err;
  } finally {
    busy.value = false;
  }
}

function outcome(i: Item): { cls: string; text: string } {
  if (i.error) return { cls: 'failed', text: `Can't be read: ${i.error}` };
  if (i.seen) return { cls: 'ignored', text: 'Already in the log, so a check skips it' };
  const d = i.dryRun;
  if (!d) return { cls: 'ignored', text: '' };
  if (d.status === 'failed') return { cls: 'failed', text: `Would fail: ${(d.error as { message?: string } | null)?.message ?? 'unknown error'}` };
  if (d.status === 'ignored') return { cls: 'ignored', text: `Would be ignored: ${(d.result as { reason?: string } | null)?.reason ?? ''}` };
  return { cls: 'processed', text: 'Would be processed' };
}
const summary = (p: Preview) => {
  const shown = p.items.length < p.fetched ? ` The first ${p.items.length} are shown.` : '';
  return `${p.fetched} item${p.fetched === 1 ? '' : 's'} in the answer: ${p.new} new, ${p.seen} already seen.${shown}`;
};
const json = (v: unknown) => JSON.stringify(v, null, 2);
</script>

<template>
  <section class="poll-preview" aria-label="Fetch from the URL">
    <p class="muted small">
      Fetch the URL once to see its items and what each new one would do. Nothing is saved or logged.<template v-if="draft"> It uses your unsaved mapping.</template>
    </p>
    <div><button type="button" :disabled="busy" @click="fetchItems">{{ busy ? 'Fetching…' : 'Fetch items' }}</button></div>
    <ProblemAlert :error="error" />
    <template v-if="out">
      <p v-if="out.error" class="error" role="alert">The URL could not be read: {{ out.error }}</p>
      <template v-else>
        <p class="small" aria-live="polite">{{ summary(out) }}</p>
        <ol v-if="out.items.length" class="preview-items">
          <li v-for="i in out.items" :key="i.index" :class="outcome(i).cls">
            <div class="preview-head">
              <span class="step-no">Item {{ i.index + 1 }}</span>
              <code v-if="i.messageId">{{ i.messageId }}</code>
              <span v-if="i.type" class="muted small">{{ i.type }}</span>
              <span class="pill" :class="outcome(i).cls">{{ i.error ? 'unreadable' : i.seen ? 'seen' : 'new' }}</span>
            </div>
            <div class="small">{{ outcome(i).text }}</div>
            <details class="small">
              <summary>Item data</summary>
              <pre class="json">{{ json(i.data) }}</pre>
            </details>
            <div v-if="!i.error && i.type" class="actions-inline">
              <button type="button" class="small" @click="emit('use', { type: i.type, data: i.data })">Test this item step by step</button>
            </div>
          </li>
        </ol>
      </template>
    </template>
  </section>
</template>
