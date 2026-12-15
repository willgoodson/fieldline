<script setup lang="ts">
// One webhook subscription (or action target's subscription): its delivery health, retry of dead ones, test send.
import { ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { pretty } from './config';
import { sendTest } from './sendTest';
import type { Sub, Transform } from './WebhooksTab.vue';

type Delivery = Answer<'/webhooks/{id}/deliveries', 'get'>['items'][number];

const props = defineProps<{ sub: Sub; transforms: Transform[]; stamp: number }>();
const emit = defineEmits<{ edit: []; changed: [] }>();

const deliveries = ref<Delivery[]>([]);
const dead = ref<Delivery[]>([]);
const counts = ref<Record<string, number>>({});
const result = ref<{ text: string; cls: string; payload?: string }>({ text: '', cls: '' });
const testing = ref(false);
const isTarget = !!props.sub.targetKey;

async function load() {
  try {
    const [all, d] = await Promise.all([
      api.get('/webhooks/{id}/deliveries', { path: { id: props.sub.id }, query: { limit: 500 } }),
      api.get('/webhooks/{id}/deliveries', { path: { id: props.sub.id }, query: { status: 'dead', limit: 50 } }),
    ]);
    deliveries.value = all.data.items;
    dead.value = d.data.items;
    const c: Record<string, number> = {};
    for (const x of all.data.items) c[x.status] = (c[x.status] ?? 0) + 1;
    counts.value = c;
  } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => props.stamp, load, { immediate: true });

async function run(fn: () => Promise<unknown>) {
  try { await fn(); emit('changed'); } catch (err) { toast(describeError(err), 'err'); }
}

const retryDead = () => run(async () => {
  const r = (await api.post('/webhooks/{id}/redeliver', { path: { id: props.sub.id }, body: { allDead: true } })).data;
  toast(`${r.requeued} deliver${r.requeued === 1 ? 'y' : 'ies'} queued again`);
});

const toggle = () => run(async () => {
  await api.patch('/webhooks/{id}', { path: { id: props.sub.id }, body: { active: !props.sub.active } });
  toast(props.sub.active ? `${props.sub.name} paused: events are not queued for it until it is resumed` : `${props.sub.name} resumed`);
});

async function remove() {
  if (!await confirmDialog({
    title: `Delete the subscription "${props.sub.name}" and its delivery history?`, message: 'The receiver stops getting events at once.', okLabel: 'Delete subscription', danger: true,
  })) return;
  await run(async () => {
    await api.delete('/webhooks/{id}', { path: { id: props.sub.id } });
    toast(`${props.sub.name} deleted`);
  });
}

async function test() {
  testing.value = true;
  result.value = { text: 'Sending a test event…', cls: '' };
  try {
    const r = await sendTest(props.sub.id, props.sub.url);
    result.value = { text: r.text, cls: r.ok ? 'ok' : 'bad', payload: r.payload };
  } catch (err) {
    result.value = { text: describeError(err), cls: 'bad' };
  }
  testing.value = false;
}

const transformName = () => (!props.sub.transform && props.sub.url.startsWith('mailto:') ? 'Email with the default message' : props.sub.transform ? (props.transforms.find((t) => t.key === props.sub.transform)?.name ?? props.sub.transform) : 'CloudEvents');
</script>

<template>
  <div class="sub-card">
    <div class="row">
      <div class="sub-main">
        <strong>{{ sub.name }}</strong>
        <span v-if="isTarget" class="pill">target {{ sub.targetKey }}</span>
        <span v-if="!sub.active" class="pill off">paused</span>
        <div class="small muted"><code class="url">{{ sub.url }}</code></div>
        <div class="small">{{ transformName() }}<template v-if="isTarget"> · workflow send/notify steps naming this key</template><template v-else> · events <code>{{ sub.eventTypes.join(', ') }}</code></template></div>
      </div>
      <div class="counts">
        <span v-for="k in (['delivered', 'pending', 'skipped', 'dead'] as const).filter((x) => counts[x])" :key="k" class="pill" :class="k">{{ counts[k] }} {{ k }}</span>
        <button v-if="counts.dead" type="button" class="small" @click="retryDead">Retry dead deliveries</button>
      </div>
    </div>
    <div class="sub-actions">
      <button type="button" class="small" :disabled="testing" :aria-label="`Send a test event to ${sub.name}`" @click="test">Send test event</button>
      <template v-if="!isTarget">
        <button type="button" class="small" :aria-label="`Edit subscription ${sub.name}`" @click="emit('edit')">Edit subscription…</button>
        <button type="button" class="small" :aria-label="`${sub.active ? 'Pause' : 'Resume'} subscription ${sub.name}`" @click="toggle">{{ sub.active ? 'Pause subscription' : 'Resume subscription' }}</button>
        <button type="button" class="small danger sub-delete" :aria-label="`Delete subscription ${sub.name}`" @click="remove">Delete subscription…</button>
      </template>
    </div>
    <div v-if="result.text" class="test-box" :class="result.cls" role="status">
      <p class="small test-result" :class="result.cls">{{ result.text }}</p>
      <details v-if="result.payload" class="small"><summary>What was sent</summary><pre class="json">{{ pretty(result.payload) }}</pre></details>
    </div>
    <div v-if="dead.length" class="dead">
      <div class="small muted">Dead deliveries: showing {{ dead.length }} of {{ counts.dead ?? 0 }}</div>
      <ul class="dead-list">
        <li v-for="d in dead" :key="d.id">
          <code>{{ d.eventType }}</code> · {{ d.attempts }} attempt{{ d.attempts === 1 ? '' : 's' }} · {{ fmtDateTime(d.createdAt) }}
          <div class="outcome failed">{{ d.lastError ?? (d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : 'No answer from the receiver') }}</div>
        </li>
      </ul>
    </div>
    <p class="small muted">{{ !deliveries.length ? 'No deliveries yet.' : deliveries.length === 1 ? 'Last delivery shown.' : `Last ${deliveries.length} deliveries shown.` }}</p>
  </div>
</template>
