<script setup lang="ts">
// Email: the SMTP server that mailto: webhooks and action targets send through, with a test email.
// The password is never sent to the browser; a stored one is kept unless a new one is typed.
import { computed, reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';

type Settings = Answer<'/email/settings', 'get'>;
type Tls = Settings['tls'];

const props = defineProps<{ active: boolean; refresh: number }>();
const TLS: { key: Tls; label: string; port: number }[] = [
  { key: 'starttls', label: 'STARTTLS (usually port 587)', port: 587 },
  { key: 'tls', label: 'TLS from the start (usually port 465)', port: 465 },
  { key: 'none', label: 'None (a relay on a trusted network only)', port: 25 },
];

const loaded = ref<Settings | null>(null);
const form = reactive({ host: '', port: 587, tls: 'starttls' as Tls, username: '', password: '', from: '', fromName: '' });
const testTo = ref('');
const busy = ref<'' | 'save' | 'test'>('');
const error = ref('');
const result = ref<{ ok: boolean; text: string } | null>(null);

function fill(s: Settings) {
  loaded.value = s;
  Object.assign(form, { host: s.host, port: s.port, tls: s.tls, username: s.username ?? '', password: '', from: s.from, fromName: s.fromName ?? '' });
}
async function load() {
  try { fill((await api.get('/email/settings')).data); } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => [props.active, props.refresh], () => { if (props.active) void load(); }, { immediate: true });

// Picking an encryption suggests its usual port when the port is still another mode's default.
watch(() => form.tls, (t) => {
  if (TLS.some((x) => x.port === form.port)) form.port = TLS.find((x) => x.key === t)!.port;
});

const dirty = computed(() => {
  const s = loaded.value;
  if (!s) return false;
  return !s.configured || form.password !== '' || form.host !== s.host || form.port !== s.port || form.tls !== s.tls
    || form.username !== (s.username ?? '') || form.from !== s.from || form.fromName !== (s.fromName ?? '');
});

async function save() {
  busy.value = 'save';
  error.value = '';
  result.value = null;
  try {
    const body = {
      host: form.host.trim(), port: Number(form.port), tls: form.tls, username: form.username.trim() || null,
      from: form.from.trim(), fromName: form.fromName.trim() || null, ...(form.password ? { password: form.password } : {}),
    };
    fill((await api.put('/email/settings', { body })).data);
    toast('Email settings saved');
  } catch (err) { error.value = describeError(err); } finally { busy.value = ''; }
}

async function test() {
  busy.value = 'test';
  error.value = '';
  result.value = null;
  try {
    const r = (await api.post('/email/test', { body: { to: testTo.value.trim() } })).data;
    result.value = { ok: r.ok, text: r.ok ? `Test email sent to ${testTo.value.trim()} (${r.latencyMs} ms). Check that inbox.` : `Not sent: ${r.error}` };
  } catch (err) { error.value = describeError(err); } finally { busy.value = ''; }
}

async function remove() {
  if (!await confirmDialog({ title: 'Remove the email settings?', message: 'Email subscriptions and targets will fail, and be retried, until a server is set up again.', okLabel: 'Remove settings', danger: true })) return;
  try {
    await api.delete('/email/settings');
    toast('Email settings removed');
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}
</script>

<template>
  <section data-panel="email">
    <div class="card-block">
      <div class="block-head">
        <h2>Email</h2>
        <span v-if="loaded" class="pill" :class="loaded.configured ? 'processed' : 'pending'">{{ loaded.configured ? 'Set up' : 'Not set up' }}</span>
      </div>
      <p class="muted small">
        The mail server Fieldline sends through. To email people, give a webhook subscription or an action target a
        <code>mailto:</code> address instead of a URL, or start from the Email template.
      </p>
      <form v-if="loaded" id="email-form" class="ops-form" @submit.prevent="save">
        <div class="form-row">
          <label>SMTP server <input v-model="form.host" name="host" required spellcheck="false" autocomplete="off" placeholder="smtp.example.com"></label>
          <label>Port <input v-model.number="form.port" name="port" type="text" inputmode="numeric" required pattern="\d{1,5}"></label>
        </div>
        <label>Encryption
          <select v-model="form.tls" name="tls">
            <option v-for="t in TLS" :key="t.key" :value="t.key">{{ t.label }}</option>
          </select>
        </label>
        <div class="form-row">
          <label>User name (optional) <input v-model="form.username" name="username" autocomplete="off" spellcheck="false"></label>
          <label>Password
            <input
              v-model="form.password" name="password" type="password" autocomplete="new-password" :disabled="!form.username.trim()"
              :placeholder="loaded.passwordSet ? 'Stored. Type a new one to replace it' : ''"
            >
          </label>
        </div>
        <div class="form-row">
          <label>Send from <input v-model="form.from" name="from" type="email" required autocomplete="off" placeholder="fieldline@example.com"></label>
          <label>Sender name (optional) <input v-model="form.fromName" name="fromName" placeholder="Fieldline"></label>
        </div>
        <p class="error" role="alert">{{ error }}</p>
        <menu class="actions">
          <button v-if="loaded.configured" type="button" class="danger" @click="remove">Remove settings…</button>
          <button id="email-save" type="submit" class="primary" :disabled="!!busy || !dirty">{{ busy === 'save' ? 'Saving…' : 'Save settings' }}</button>
        </menu>
        <p class="muted small">
          The password is stored encrypted and never shown again.
          <template v-if="loaded.updatedAt">Last changed {{ fmtDateTime(loaded.updatedAt) }}{{ loaded.updatedBy ? ` by ${loaded.updatedBy}` : '' }}.</template>
        </p>
      </form>
    </div>
    <div v-if="loaded?.configured" class="card-block">
      <form class="ops-form" @submit.prevent="test">
        <label>Send a test email to
          <input v-model="testTo" name="testTo" type="email" required autocomplete="email" placeholder="you@example.com">
        </label>
        <p v-if="result" class="test-result" :class="result.ok ? 'ok' : 'bad'" :role="result.ok ? 'status' : 'alert'">{{ result.text }}</p>
        <menu class="actions"><button type="submit" :disabled="!!busy">{{ busy === 'test' ? 'Sending…' : 'Send test email' }}</button></menu>
      </form>
    </div>
  </section>
</template>
