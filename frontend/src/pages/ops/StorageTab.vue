<script setup lang="ts">
// File storage: where photos and documents are kept (local disk, S3-compatible or FTP/FTPS), with a connection test.
// Credentials are never sent to the browser; a saved one shows as ******** and is kept unless replaced.
import { computed, reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { fmtBytes } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';

type Settings = Answer<'/admin/storage', 'get'>;
type Kind = Settings['active'];

const props = defineProps<{ active: boolean; refresh: number }>();
const KINDS: { key: Kind; label: string; help: string }[] = [
  { key: 'local', label: 'Local disk', help: 'The server keeps files in a folder. Nothing else to set up. Photos and documents go through the server.' },
  { key: 's3', label: 'S3-compatible', help: 'An S3 bucket (AWS S3, MinIO, SeaweedFS, Cloudflare R2…). Phones and browsers upload to the bucket directly with short-lived links.' },
  { key: 'ftp', label: 'FTP / FTPS', help: 'An FTP or FTPS server. The Fieldline server streams every upload and download.' },
];

const loaded = ref<Settings | null>(null);
const pick = ref<Kind>('local');
const form = reactive({
  local: { dir: '' },
  s3: { endpoint: '', publicEndpoint: '', region: 'us-east-1', bucket: '', accessKeyId: '', secretAccessKey: '', forcePathStyle: true, presignSeconds: 900 },
  ftp: { host: '', port: 21, user: '', password: '', dir: '/fieldline', tls: 'none' as 'none' | 'explicit' | 'implicit', skipVerify: false },
});
const busy = ref<'' | 'test' | 'save'>('');
const result = ref<{ ok: boolean; text: string } | null>(null);
const error = ref('');

function fill(s: Settings) {
  loaded.value = s;
  pick.value = s.active;
  form.local.dir = s.local.dir;
  const { configured: _s3, ...s3 } = s.s3;
  Object.assign(form.s3, s3);
  const { configured: _ftp, ...ftp } = s.ftp;
  Object.assign(form.ftp, ftp);
}

async function load() {
  try { fill((await api.get('/admin/storage')).data); } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => [props.active, props.refresh], () => { if (props.active) void load(); }, { immediate: true });

const current = computed(() => KINDS.find((k) => k.key === pick.value)!);
const dirty = computed(() => !loaded.value || pick.value !== loaded.value.active || JSON.stringify(form[pick.value]) !== JSON.stringify(settingsOf(loaded.value, pick.value)));
function settingsOf(s: Settings, k: Kind) {
  if (k === 'local') return s.local;
  const { configured: _c, ...rest } = s[k];
  return rest;
}

/** What the form holds for the picked back-end; saved credentials stay "********" and so are kept as they are. */
const draft = () => ({ ...form[pick.value] });

async function test() {
  busy.value = 'test';
  result.value = null;
  error.value = '';
  try {
    const r = (await api.post('/admin/storage/test', { body: { backend: pick.value, config: draft() } })).data;
    result.value = { ok: r.ok, text: r.ok ? `${r.message} (${r.durationMs} ms)` : r.message };
  } catch (err) { error.value = describeError(err); } finally { busy.value = ''; }
}

async function save() {
  busy.value = 'save';
  result.value = null;
  error.value = '';
  try {
    fill((await api.put('/admin/storage', { body: { active: pick.value, [pick.value]: draft() } })).data);
    toast(`New files are stored in ${current.value.label}`);
  } catch (err) { error.value = describeError(err); } finally { busy.value = ''; }
}

const limits = computed(() => [...(loaded.value?.limits ?? [])]);
</script>

<template>
  <section data-panel="storage">
    <div class="card-block">
      <div class="block-head">
        <h2>File storage</h2>
        <span v-if="loaded" class="pill" :class="loaded.active === pick ? 'processed' : 'pending'">Active: {{ KINDS.find((k) => k.key === loaded!.active)?.label }}</span>
      </div>
      <p class="muted small">Where photos and documents are kept. Files stored earlier stay where they are and stay available after you switch.</p>
      <form v-if="loaded" id="storage-form" class="ops-form" @submit.prevent="save">
        <label>Store new files in
          <select id="storage-kind" v-model="pick">
            <option v-for="k in KINDS" :key="k.key" :value="k.key">{{ k.label }}</option>
          </select>
        </label>
        <p class="muted small">{{ current.help }}</p>

        <template v-if="pick === 'local'">
          <label>Folder on the server <input v-model="form.local.dir" name="dir" required spellcheck="false" placeholder="./data/files"></label>
        </template>

        <template v-else-if="pick === 's3'">
          <div class="form-row">
            <label>Endpoint <input v-model="form.s3.endpoint" name="endpoint" type="url" required spellcheck="false" placeholder="https://s3.example.com"></label>
            <label>Bucket <input v-model="form.s3.bucket" name="bucket" required spellcheck="false"></label>
          </div>
          <div class="form-row">
            <label>Access key ID <input v-model="form.s3.accessKeyId" name="accessKeyId" type="password" autocomplete="off" spellcheck="false"></label>
            <label>Secret access key <input v-model="form.s3.secretAccessKey" name="secretAccessKey" type="password" autocomplete="off" spellcheck="false"></label>
          </div>
          <div class="form-row">
            <label>Region <input v-model="form.s3.region" name="region" spellcheck="false"></label>
            <label>Link lifetime (seconds) <input v-model.number="form.s3.presignSeconds" name="presignSeconds" type="number" min="60" max="604800"></label>
          </div>
          <label>Public endpoint (only when browsers reach the bucket at a different address)
            <input v-model="form.s3.publicEndpoint" name="publicEndpoint" spellcheck="false" placeholder="optional">
          </label>
          <label class="inline"><input v-model="form.s3.forcePathStyle" name="forcePathStyle" type="checkbox"> Path-style addressing (MinIO, SeaweedFS and most self-hosted servers)</label>
        </template>

        <template v-else>
          <div class="form-row">
            <label>Host <input v-model="form.ftp.host" name="host" required spellcheck="false" placeholder="ftp.example.com"></label>
            <label>Port <input v-model.number="form.ftp.port" name="port" type="number" min="1" max="65535" required></label>
          </div>
          <div class="form-row">
            <label>User <input v-model="form.ftp.user" name="user" autocomplete="off" spellcheck="false"></label>
            <label>Password <input v-model="form.ftp.password" name="password" type="password" autocomplete="off"></label>
          </div>
          <div class="form-row">
            <label>Folder <input v-model="form.ftp.dir" name="dir" spellcheck="false" placeholder="/fieldline"></label>
            <label>Encryption
              <select v-model="form.ftp.tls" name="tls">
                <option value="none">None (plain FTP)</option>
                <option value="explicit">FTPS, explicit (AUTH TLS)</option>
                <option value="implicit">FTPS, implicit (TLS port)</option>
              </select>
            </label>
          </div>
          <label class="inline"><input v-model="form.ftp.skipVerify" name="skipVerify" type="checkbox"> Accept a self-signed certificate</label>
        </template>

        <p v-if="result" id="storage-result" class="test-result" :class="result.ok ? 'ok' : 'bad'" :role="result.ok ? 'status' : 'alert'">{{ result.ok ? '✓' : '✗' }} {{ result.text }}</p>
        <p class="error" role="alert">{{ error }}</p>
        <menu class="actions">
          <button id="storage-test" type="button" :disabled="!!busy" @click="test">{{ busy === 'test' ? 'Testing…' : 'Test connection' }}</button>
          <button id="storage-save" type="submit" class="primary" :disabled="!!busy || !dirty">{{ busy === 'save' ? 'Saving…' : 'Save changes' }}</button>
        </menu>
        <p class="muted small">Test connection writes, reads back and deletes a small file. Saving a different back-end runs the same test first. Credentials are stored encrypted and are never shown again.</p>
      </form>
    </div>
    <div v-if="limits.length" class="card-block">
      <details>
        <summary>Accepted photos and documents</summary>
        <p class="muted small">The server checks each file's content against its type, not only its name.</p>
        <table class="grid stack-table">
          <thead><tr><th>Type</th><th class="num">Largest file</th></tr></thead>
          <tbody><tr v-for="l in limits" :key="l.contentType"><td>{{ l.contentType }}</td><td class="num" data-label="Largest file">{{ fmtBytes(l.maxBytes) }}</td></tr></tbody>
        </table>
      </details>
    </div>
  </section>
</template>
