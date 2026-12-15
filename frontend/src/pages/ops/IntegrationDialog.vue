<script setup lang="ts">
// Add an inbound integration (name, key, how messages arrive and what to start from), or edit one. Messages either
// arrive signed at the inbound URL ("They send to Fieldline") or Fieldline checks a URL on a schedule and turns each
// new item into a message ("Fieldline checks their URL"). The mapping itself is edited on the integration's Mapping
// tab. Saving a new push integration answers with its signing secret (shown once by the parent).
import { computed, reactive, ref, useId, watch } from 'vue';
import { api, type Answer, type Body } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { ApiError } from '@/shared/problem';
import { apiErrors, checkKey, fieldAttrs, keyFromName, KEY_RULE, URL_RE, useErrors, type Errors } from './formErrors';
import type { Preset } from './integrations/mapping';
import type { Integration } from './IntegrationsTab.vue';

type Saved = Answer<'/integrations/{key}', 'put'>;
type PollBody = NonNullable<Body<'/integrations/{key}', 'put'>['poll']>;

const props = defineProps<{ integ: Integration | null; presets: Preset[]; taken: string[] }>();
const emit = defineEmits<{ cancel: []; saved: [out: Saved] }>();

const integ = props.integ;
const uid = useId();
const stored = integ?.poll ?? null;
const storedAuth = stored?.auth ?? null;

// Template descriptions use Markdown-style `code`; show them as plain text.
const plain = (text: string) => text.replace(/`/g, '');
const form = reactive({
  start: '', name: integ?.name ?? '', key: integ?.key ?? '',
  mode: (integ?.mode ?? 'push') as 'push' | 'poll',
  url: stored?.url ?? '', interval: String(stored?.intervalMinutes ?? 5), format: (stored?.format ?? 'json') as 'json' | 'csv',
  itemsPath: stored?.itemsPath ?? '', messageId: stored?.messageId ?? '',
  typeFrom: (stored?.typeExpr ? 'expr' : 'fixed') as 'fixed' | 'expr', type: stored?.type ?? '', typeExpr: stored?.typeExpr ?? '',
  /** Credentials: none, or a kind with its fields. An empty secret keeps the saved one. */
  authKind: (storedAuth?.kind ?? '') as '' | 'bearer' | 'basic', token: '', username: storedAuth?.username ?? '', password: '',
  headers: Object.entries(stored?.headers ?? {}).map(([name, value]) => ({ name, value })),
});
const showAuth = ref(!!storedAuth);
const showMore = ref(form.headers.length > 0);
let keyTouched = !!integ;
const busy = ref(false);
const formEl = ref<HTMLFormElement | null>(null);
const { errors, state, set, focusFirst, recheck } = useErrors();
const chosen = computed(() => props.presets.find((p) => p.key === form.start) ?? null);
const polling = computed(() => form.mode === 'poll');
/** The saved secret is kept while the kind is unchanged and nothing new is typed. */
const keepsSecret = computed(() => !!storedAuth && storedAuth.kind === form.authKind);

// A template fills in the name until the person types their own; the key follows the name until it is edited.
watch(chosen, (p, before) => {
  if (integ) return;
  if (!form.name || form.name === before?.name) form.name = p?.name ?? '';
});
watch(() => form.name, (name) => { if (!keyTouched) form.key = keyFromName(name, props.taken); });

function addCredentials() {
  showAuth.value = true;
  if (!form.authKind) form.authKind = 'bearer';
}
function removeCredentials() {
  showAuth.value = false;
  form.authKind = '';
  form.token = form.password = '';
}

function check(): Errors {
  const k = form.key.trim();
  const out: Errors = {
    name: form.name.trim() ? '' : 'Enter a name, such as the other system and where it runs.',
    key: integ ? '' : checkKey(k) || (props.taken.includes(k) ? `Another integration already uses the key "${k}". Pick another.` : ''),
  };
  if (!polling.value) return out;
  const minutes = Number(form.interval.trim());
  out.url = !form.url.trim() ? 'Enter the URL Fieldline should check.' : URL_RE.test(form.url.trim()) ? '' : 'Enter a full URL that starts with https:// (or http://).';
  out.interval = /^\d+$/.test(form.interval.trim()) && minutes >= 1 && minutes <= 1440 ? '' : 'Enter a whole number of minutes from 1 to 1440.';
  out.messageId = form.messageId.trim() ? '' : 'Enter how to tell items apart, such as item.id.';
  if (form.typeFrom === 'fixed') out.type = form.type.trim() ? '' : 'Enter the message type, such as order.changed.';
  else out.typeExpr = form.typeExpr.trim() ? '' : 'Enter an expression that gives the message type.';
  if (showAuth.value && form.authKind === 'bearer') out.token = form.token.trim() || keepsSecret.value ? '' : 'Enter the token.';
  if (showAuth.value && form.authKind === 'basic') {
    out.username = form.username.trim() ? '' : 'Enter the username.';
    out.password = form.password || keepsSecret.value ? '' : 'Enter the password.';
  }
  const names = form.headers.map((h) => h.name.trim()).filter(Boolean);
  out.headers = names.some((n) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(n)) ? 'Header names use letters, digits and - only (for example X-Account).'
    : names.some((n) => /^(authorization|cookie)$/i.test(n)) ? 'Put credentials under Add credentials, so they are stored encrypted.' : '';
  return out;
}

function pollBody(): PollBody {
  const headers = Object.fromEntries(form.headers.filter((h) => h.name.trim()).map((h) => [h.name.trim(), h.value.trim()]));
  let auth: PollBody['auth'] = null;
  if (showAuth.value && form.authKind === 'bearer') auth = { kind: 'bearer', token: form.token.trim() };
  if (showAuth.value && form.authKind === 'basic') auth = { kind: 'basic', username: form.username.trim(), password: form.password };
  return {
    url: form.url.trim(), intervalMinutes: Number(form.interval.trim()), format: form.format,
    itemsPath: form.format === 'json' ? form.itemsPath.trim() : '', messageId: form.messageId.trim(),
    ...(form.typeFrom === 'fixed' ? { type: form.type.trim(), typeExpr: '' } : { type: '', typeExpr: form.typeExpr.trim() }),
    headers, auth,
  };
}

/** The API's problems with the URL check, keyed by this form's field names. */
const POLL_FIELDS: Record<string, string> = {
  '/poll/url': 'url', '/poll/intervalMinutes': 'interval', '/poll/itemsPath': 'itemsPath', '/poll/messageId': 'messageId', '/poll/type': 'type',
  '/poll/typeExpr': 'typeExpr', '/poll/auth/token': 'token', '/poll/auth/username': 'username', '/poll/auth/password': 'password', '/poll/format': 'format',
};
function pollProblems(err: unknown): Errors | null {
  if (!(err instanceof ApiError) || err.body?.code !== 'invalid_poll') return null;
  const out: Errors = {};
  for (const p of (err.body.details?.problems ?? []) as { path: string; message: string }[]) {
    const field = p.path.startsWith('/poll/headers/') ? 'headers' : POLL_FIELDS[p.path] ?? 'url';
    out[field] ||= p.message;
  }
  return out;
}

async function save() {
  set(check());
  if (focusFirst(formEl.value)) return;
  busy.value = true;
  try {
    const k = form.key.trim();
    const connection = polling.value ? { mode: 'poll' as const, poll: pollBody() } : { mode: 'push' as const };
    const body = integ
      ? { adapter: integ.adapter, name: form.name.trim(), ...connection }
      : { adapter: 'generic', name: form.name.trim(), config: (chosen.value?.config ?? { settings: {}, messages: [] }) as Record<string, unknown>, ...connection };
    emit('saved', (await api.put('/integrations/{key}', { path: { key: k }, body })).data);
  } catch (err) {
    const poll = pollProblems(err);
    if (poll) {
      set(poll);
    } else {
      const out = apiErrors(err, {
        '/name': 'Name', '/key': 'Key', '/poll/url': 'URL', '/poll/intervalMinutes': 'Check every', '/poll/messageId': 'Message id',
      });
      const fields: Errors = {};
      for (const [f, msg] of Object.entries(out.fields)) fields[POLL_FIELDS[`/${f}`] ?? f] = msg;
      set(fields, out.other);
    }
    if (polling.value && (errors.headers)) showMore.value = true;
    focusFirst(formEl.value);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="integ ? `Edit ${integ.name}` : 'Add inbound integration'" @close="emit('cancel')">
    <form ref="formEl" class="ops-form" novalidate @submit.prevent="save" @focusout="recheck($event, check)">
      <fieldset class="adapter-list">
        <legend>How work arrives</legend>
        <label class="adapter-option">
          <input v-model="form.mode" type="radio" name="mode" value="push">
          <span class="template-text"><strong>They send to Fieldline</strong><span class="muted small">The other system posts signed messages to an inbound URL.</span></span>
        </label>
        <label class="adapter-option">
          <input v-model="form.mode" type="radio" name="mode" value="poll">
          <span class="template-text"><strong>Fieldline checks their URL</strong><span class="muted small">For systems that can list their records but can't send webhooks. New items are picked up on a schedule.</span></span>
        </label>
      </fieldset>

      <div class="form-row">
        <label>Name
          <input v-model="form.name" v-bind="fieldAttrs(errors, uid, 'name')" autocomplete="off" placeholder="e.g. CRM production">
          <span v-if="errors.name" :id="`${uid}-name-err`" class="field-error">{{ errors.name }}</span>
        </label>
        <label>Key{{ polling ? '' : ' (part of the inbound URL)' }}
          <input
            v-model="form.key" v-bind="fieldAttrs(errors, uid, 'key', !integ)" :readonly="!!integ" spellcheck="false" autocomplete="off"
            placeholder="crm" @input="keyTouched = true"
          >
          <span v-if="errors.key" :id="`${uid}-key-err`" class="field-error">{{ errors.key }}</span>
          <span v-else-if="!integ" :id="`${uid}-key-hint`" class="field-hint">{{ KEY_RULE }} It can't be changed later.</span>
        </label>
      </div>

      <template v-if="polling">
        <div class="poll-fields">
          <label>URL to check
            <input v-model="form.url" v-bind="fieldAttrs(errors, uid, 'url', true)" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://crm.example.com/api/orders?status=open">
            <span v-if="errors.url" :id="`${uid}-url-err`" class="field-error">{{ errors.url }}</span>
            <span v-else :id="`${uid}-url-hint`" class="field-hint">Fieldline sends a GET request and reads the list of items in the answer.</span>
          </label>
          <div class="form-row">
            <label>Check every (minutes)
              <input v-model="form.interval" v-bind="fieldAttrs(errors, uid, 'interval', true)" type="text" inputmode="numeric" autocomplete="off">
              <span v-if="errors.interval" :id="`${uid}-interval-err`" class="field-error">{{ errors.interval }}</span>
              <span v-else :id="`${uid}-interval-hint`" class="field-hint">At least 1. Default 5.</span>
            </label>
            <fieldset class="plain-fieldset">
              <legend>Answer format</legend>
              <div class="mode-toggle" role="group" aria-label="Answer format">
                <button type="button" :aria-pressed="form.format === 'json'" @click="form.format = 'json'">JSON</button>
                <button type="button" :aria-pressed="form.format === 'csv'" @click="form.format = 'csv'">CSV</button>
              </div>
            </fieldset>
          </div>
          <label v-if="form.format === 'json'">Where the items are (optional)
            <input v-model="form.itemsPath" v-bind="fieldAttrs(errors, uid, 'itemsPath', true)" class="mono-input" autocomplete="off" spellcheck="false" placeholder="data.orders">
            <span v-if="errors.itemsPath" :id="`${uid}-itemsPath-err`" class="field-error">{{ errors.itemsPath }}</span>
            <span v-else :id="`${uid}-itemsPath-hint`" class="field-hint">The path to the list in the answer. Leave empty if the answer is the list.</span>
          </label>
          <p v-else class="muted small">The first row names the columns; each other row is one item.</p>
          <label>Message id
            <input v-model="form.messageId" v-bind="fieldAttrs(errors, uid, 'messageId', true)" class="mono-input" autocomplete="off" spellcheck="false" placeholder="item.id + ':' + item.updated_at">
            <span v-if="errors.messageId" :id="`${uid}-messageId-err`" class="field-error">{{ errors.messageId }}</span>
            <span v-else :id="`${uid}-messageId-hint`" class="field-hint">An item whose id was seen before is skipped. Include a "last changed" field to pick up changes.</span>
          </label>
          <fieldset class="plain-fieldset">
            <legend>Message type</legend>
            <div class="type-choice">
              <label class="check"><input v-model="form.typeFrom" type="radio" name="typeFrom" value="fixed"> The same for every item</label>
              <label class="check"><input v-model="form.typeFrom" type="radio" name="typeFrom" value="expr"> Worked out from each item</label>
            </div>
            <label v-if="form.typeFrom === 'fixed'" class="sr-label">
              <span class="visually-hidden">Message type</span>
              <input v-model="form.type" v-bind="fieldAttrs(errors, uid, 'type')" autocomplete="off" spellcheck="false" placeholder="order.changed">
              <span v-if="errors.type" :id="`${uid}-type-err`" class="field-error">{{ errors.type }}</span>
            </label>
            <label v-else class="sr-label">
              <span class="visually-hidden">Message type expression</span>
              <input v-model="form.typeExpr" v-bind="fieldAttrs(errors, uid, 'typeExpr')" class="mono-input" autocomplete="off" spellcheck="false" placeholder="item.status == 'cancelled' ? 'order.cancelled' : 'order.changed'">
              <span v-if="errors.typeExpr" :id="`${uid}-typeExpr-err`" class="field-error">{{ errors.typeExpr }}</span>
            </label>
          </fieldset>

          <div v-if="!showAuth"><button type="button" class="small" @click="addCredentials">Add credentials…</button></div>
          <fieldset v-else class="adapter-list">
            <legend>Credentials</legend>
            <div class="mode-toggle" role="group" aria-label="Kind of credentials">
              <button type="button" :aria-pressed="form.authKind === 'bearer'" @click="form.authKind = 'bearer'">Bearer token</button>
              <button type="button" :aria-pressed="form.authKind === 'basic'" @click="form.authKind = 'basic'">Username and password</button>
            </div>
            <label v-if="form.authKind === 'bearer'">Token
              <input v-model="form.token" v-bind="fieldAttrs(errors, uid, 'token', true)" type="password" autocomplete="new-password" :placeholder="keepsSecret ? 'Saved; type to replace it' : ''">
              <span v-if="errors.token" :id="`${uid}-token-err`" class="field-error">{{ errors.token }}</span>
              <span v-else :id="`${uid}-token-hint`" class="field-hint">Sent as Authorization: Bearer. Stored encrypted and never shown again.</span>
            </label>
            <div v-else class="form-row">
              <label>Username
                <input v-model="form.username" v-bind="fieldAttrs(errors, uid, 'username')" autocomplete="off">
                <span v-if="errors.username" :id="`${uid}-username-err`" class="field-error">{{ errors.username }}</span>
              </label>
              <label>Password
                <input v-model="form.password" v-bind="fieldAttrs(errors, uid, 'password', true)" type="password" autocomplete="new-password" :placeholder="keepsSecret ? 'Saved; type to replace it' : ''">
                <span v-if="errors.password" :id="`${uid}-password-err`" class="field-error">{{ errors.password }}</span>
                <span v-else :id="`${uid}-password-hint`" class="field-hint">Stored encrypted and never shown again.</span>
              </label>
            </div>
            <div><button type="button" class="small" @click="removeCredentials">Remove credentials</button></div>
          </fieldset>

          <details class="advanced" :open="showMore" @toggle="showMore = ($event.target as HTMLDetailsElement).open">
            <summary>Extra headers</summary>
            <div class="header-rows">
              <div v-for="(h, i) in form.headers" :key="i" class="header-row">
                <input v-model="h.name" :aria-label="`Header ${i + 1} name`" name="headers" autocomplete="off" spellcheck="false" placeholder="X-Account" :aria-invalid="errors.headers ? 'true' : undefined">
                <input v-model="h.value" :aria-label="`Header ${i + 1} value`" autocomplete="off" spellcheck="false" placeholder="value">
                <button type="button" class="small" :aria-label="`Remove header ${h.name || i + 1}`" @click="form.headers.splice(i, 1)">Remove</button>
              </div>
              <span v-if="errors.headers" class="field-error">{{ errors.headers }}</span>
              <div><button type="button" class="small" @click="form.headers.push({ name: '', value: '' })">Add a header</button></div>
              <span class="muted small">For values that are not secret, such as an account id. Use credentials for keys and tokens.</span>
            </div>
          </details>
        </div>
      </template>

      <fieldset v-if="!integ" class="adapter-list">
        <legend>Start the mapping from</legend>
        <label class="adapter-option">
          <input v-model="form.start" type="radio" name="start" value="">
          <span class="template-text"><strong>A blank mapping</strong><span class="muted small">Map your own message types to job steps.</span></span>
        </label>
        <label v-for="p in presets" :key="p.key" class="adapter-option">
          <input v-model="form.start" type="radio" name="start" :value="p.key">
          <span class="template-text">
            <strong>{{ p.name }}</strong><span class="muted small">{{ plain(p.description) }}</span>
            <span class="muted small template-types">Messages: <code v-for="m in p.messages" :key="m.type">{{ m.type }}</code></span>
          </span>
        </label>
      </fieldset>
      <p v-if="!integ" class="muted small">
        Each message runs the steps you map for its type, through the integration's own service client, so every change is audited.
        You can change the mapping afterwards, on the Mapping tab, and test it before anything arrives.
      </p>
      <p class="error-summary" role="alert">{{ state.summary }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ integ ? 'Save changes' : 'Add integration' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
