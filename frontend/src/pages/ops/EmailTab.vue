<script setup lang="ts">
// Email: the SMTP server that mailto: webhooks and action targets send through, with a test email.
// The password is never sent to the browser; a stored one is kept unless a new one is typed.
import { computed, reactive, ref, useId, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { apiErrors, EMAIL_RE, fieldAttrs, useErrors, type Errors } from './formErrors';

type Settings = Answer<'/email/settings', 'get'>;
type Tls = Settings['tls'];

const props = defineProps<{ active: boolean; refresh: number }>();
const TLS: { key: Tls; label: string; port: number }[] = [
  { key: 'starttls', label: 'STARTTLS (usually port 587)', port: 587 },
  { key: 'tls', label: 'TLS from the start (usually port 465)', port: 465 },
  { key: 'none', label: 'None (a relay on a trusted network only)', port: 25 },
];

const loaded = ref<Settings | null>(null);
const form = reactive({ host: '', port: '587' as string | number, tls: 'starttls' as Tls, username: '', password: '', from: '', fromName: '' });
const testTo = ref('');
const busy = ref<'' | 'save' | 'test'>('');
const uid = useId();
const formEl = ref<HTMLFormElement | null>(null);
const testEl = ref<HTMLFormElement | null>(null);
const { errors, state, set, focusFirst, recheck } = useErrors();
const test$ = useErrors();
const result = ref<{ ok: boolean; text: string } | null>(null);

function fill(s: Settings) {
  loaded.value = s;
  Object.assign(form, { host: s.host, port: String(s.port), tls: s.tls, username: s.username ?? '', password: '', from: s.from, fromName: s.fromName ?? '' });
}
async function load() {
  try { fill((await api.get('/email/settings')).data); } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => [props.active, props.refresh], () => { if (props.active) void load(); }, { immediate: true });

// Picking an encryption suggests its usual port when the port is still another mode's default.
watch(() => form.tls, (t) => {
  if (TLS.some((x) => String(x.port) === String(form.port).trim())) form.port = String(TLS.find((x) => x.key === t)!.port);
});

const dirty = computed(() => {
  const s = loaded.value;
  if (!s) return false;
  return !s.configured || form.password !== '' || form.host !== s.host || String(form.port).trim() !== String(s.port) || form.tls !== s.tls
    || form.username !== (s.username ?? '') || form.from !== s.from || form.fromName !== (s.fromName ?? '');
});

const PORT_ERROR = 'Port must be a whole number between 1 and 65535 (usually 587, 465 or 25).';
function check(): Errors {
  const port = String(form.port).trim();
  const n = Number(port);
  const from = form.from.trim();
  return {
    host: form.host.trim() ? (/\s/.test(form.host.trim()) ? 'The server name has no spaces, like smtp.example.com.' : '') : 'Enter the mail server, like smtp.example.com.',
    port: /^\d{1,5}$/.test(port) && n >= 1 && n <= 65535 ? '' : PORT_ERROR,
    from: !from ? 'Enter the address emails come from, like fieldline@example.com.' : EMAIL_RE.test(from) ? '' : `"${from}" is not an email address, like fieldline@example.com.`,
  };
}

async function save() {
  result.value = null;
  set(check());
  if (focusFirst(formEl.value)) return;
  busy.value = 'save';
  try {
    const body = {
      host: form.host.trim(), port: Number(String(form.port).trim()), tls: form.tls, username: form.username.trim() || null,
      from: form.from.trim(), fromName: form.fromName.trim() || null, ...(form.password ? { password: form.password } : {}),
    };
    fill((await api.put('/email/settings', { body })).data);
    toast('Email settings saved');
  } catch (err) {
    const out = apiErrors(err, { '/host': 'SMTP server', '/port': 'Port', '/from': 'Send from', '/fromName': 'Sender name', '/username': 'User name', '/password': 'Password' }, { '/port': PORT_ERROR });
    set(out.fields, out.other);
    focusFirst(formEl.value);
  } finally { busy.value = ''; }
}

const checkTest = (): Errors => {
  const to = testTo.value.trim();
  return { testTo: !to ? 'Enter the address to send the test to.' : EMAIL_RE.test(to) ? '' : `"${to}" is not an email address, like you@example.com.` };
};
async function test() {
  result.value = null;
  test$.set(checkTest());
  if (test$.focusFirst(testEl.value)) return;
  busy.value = 'test';
  try {
    const r = (await api.post('/email/test', { body: { to: testTo.value.trim() } })).data;
    result.value = { ok: r.ok, text: r.ok ? `Test email sent to ${testTo.value.trim()} (${r.latencyMs} ms). Check that inbox.` : `Not sent: ${r.error}` };
  } catch (err) {
    const out = apiErrors(err, { '/to': 'The address' });
    test$.set(out.fields.to ? { testTo: out.fields.to } : {}, out.other);
    test$.focusFirst(testEl.value);
  } finally { busy.value = ''; }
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
      <form v-if="loaded" id="email-form" ref="formEl" class="ops-form" novalidate @submit.prevent="save" @focusout="recheck(($event.target as HTMLInputElement).name, check())">
        <div class="form-row">
          <label>SMTP server
            <input v-model="form.host" v-bind="fieldAttrs(errors, uid, 'host')" spellcheck="false" autocomplete="off" placeholder="smtp.example.com">
            <span v-if="errors.host" :id="`${uid}-host-err`" class="field-error">{{ errors.host }}</span>
          </label>
          <label>Port
            <input v-model="form.port" v-bind="fieldAttrs(errors, uid, 'port')" type="text" inputmode="numeric" autocomplete="off">
            <span v-if="errors.port" :id="`${uid}-port-err`" class="field-error">{{ errors.port }}</span>
          </label>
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
          <label>Send from
            <input v-model="form.from" v-bind="fieldAttrs(errors, uid, 'from')" type="email" autocomplete="off" placeholder="fieldline@example.com">
            <span v-if="errors.from" :id="`${uid}-from-err`" class="field-error">{{ errors.from }}</span>
          </label>
          <label>Sender name (optional) <input v-model="form.fromName" name="fromName" placeholder="Fieldline"></label>
        </div>
        <p class="error-summary" role="alert">{{ state.summary }}</p>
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
      <form ref="testEl" class="ops-form" novalidate @submit.prevent="test" @focusout="test$.recheck(($event.target as HTMLInputElement).name, checkTest())">
        <label>Send a test email to
          <input v-model="testTo" v-bind="fieldAttrs(test$.errors, uid, 'testTo')" type="email" autocomplete="email" placeholder="you@example.com">
          <span v-if="test$.errors.testTo" :id="`${uid}-testTo-err`" class="field-error">{{ test$.errors.testTo }}</span>
        </label>
        <p class="error-summary" role="alert">{{ test$.state.summary }}</p>
        <p v-if="result" class="test-result" :class="result.ok ? 'ok' : 'bad'" :role="result.ok ? 'status' : 'alert'">{{ result.text }}</p>
        <menu class="actions"><button type="submit" :disabled="!!busy">{{ busy === 'test' ? 'Sending…' : 'Send test email' }}</button></menu>
      </form>
    </div>
  </section>
</template>
