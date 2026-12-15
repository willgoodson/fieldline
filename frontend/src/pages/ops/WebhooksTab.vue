<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import SecretDialog from './SecretDialog.vue';
import SubscriptionCard from './SubscriptionCard.vue';
import type { Preset } from './PresetPicker.vue';
import type { Transform } from './TransformFields.vue';
import WebhookDialog from './WebhookDialog.vue';

export type Sub = Answer<'/webhooks', 'get'>['items'][number];
export type { Transform };

const props = defineProps<{ active: boolean; refresh: number; canConfig: boolean }>();

const subs = ref<Sub[]>([]);
const transforms = ref<Transform[]>([]);
const presets = ref<Preset[]>([]);
const loaded = ref(false);
const stamp = ref(0);
const dialog = ref<{ sub: Sub | null } | null>(null);
const secret = ref<{ name: string; secret: string } | null>(null);

const plain = computed(() => subs.value.filter((s) => !s.targetKey));
const targets = computed(() => subs.value.filter((s) => s.targetKey));

async function load() {
  try {
    const [list, tf] = await Promise.all([api.get('/webhooks'), transforms.value.length ? null : api.get('/webhooks/transforms')]);
    if (tf) transforms.value = tf.data.items;
    subs.value = list.data.items;
    loaded.value = true;
    stamp.value += 1;
  } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => [props.active, props.refresh], () => { if (props.active) void load(); }, { immediate: true });

async function add() {
  try {
    if (!transforms.value.length) transforms.value = (await api.get('/webhooks/transforms')).data.items;
    if (!presets.value.length) presets.value = (await api.get('/webhooks/presets')).data.items;
    dialog.value = { sub: null };
  } catch (err) { toast(describeError(err), 'err'); }
}

function saved(created: Answer<'/webhooks', 'post'> | null) {
  dialog.value = null;
  if (created?.secret && !created.url.startsWith('mailto:')) secret.value = { name: created.name, secret: created.secret };
  void load();
}
</script>

<template>
  <section data-panel="outbound">
    <div class="block-head">
      <p class="muted small">Subscriptions push events to other systems. A transform reshapes events for a specific receiver; events it does not apply to are skipped, not sent.</p>
      <button id="add-subscription" type="button" class="primary" @click="add">Add subscription…</button>
    </div>
    <div id="subscriptions">
      <p v-if="loaded && !plain.length" class="empty">No subscriptions yet. Add one to push events to another system.</p>
      <SubscriptionCard v-for="s in plain" :key="s.id" :sub="s" :transforms="transforms" :stamp="stamp" @edit="dialog = { sub: s }" @changed="load" />
      <template v-if="targets.length">
        <h2 class="section-title">Action targets</h2>
        <p class="muted small">{{ canConfig ? 'Delivery health for workflow send and notify targets. Set them up in the Action targets tab.' : 'Delivery health for workflow send and notify targets. An admin sets them up.' }}</p>
        <SubscriptionCard v-for="s in targets" :key="s.id" :sub="s" :transforms="transforms" :stamp="stamp" @changed="load" />
      </template>
    </div>
    <WebhookDialog v-if="dialog" :sub="dialog.sub" :transforms="transforms" :presets="presets" @cancel="dialog = null" @saved="saved" />
    <SecretDialog
      v-if="secret" :title="`${secret.name} is set up`" intro="The receiver verifies each delivery with this secret (Standard Webhooks: webhook-id, webhook-timestamp, webhook-signature headers)."
      :items="[{ label: 'Signing secret', value: secret.secret, copyLabel: 'Copy secret' }]" @done="secret = null"
    />
  </section>
</template>
