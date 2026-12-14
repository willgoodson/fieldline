<script setup lang="ts">
// Job notes thread, shared by the job page, the dispatch board and the field app.
//
// - `fetchJson(path)` returns parsed JSON (it may come from an offline cache); by default notes come from the API.
// - `send(cmd)` is optional. When given, posting goes through it with
//   { type: 'addComment', jobId, clientCommentId, body, visibility } and it resolves to { queued: boolean }.
//   A queued note shows "Waiting for signal" until the server returns it. Without `send`, notes are posted directly.
// Editing and deleting need signal, so they always go straight to the API.
import { computed, onMounted, ref } from 'vue';
import '../migrate-storage';
import { api, type Answer } from '../api';
import { FIELD_ROLES, type Me } from '../app';
import { confirmDialog } from '../dialogs';
import { fmtDateTime, humanize } from '../format';
import { ApiError, problemText } from '../problem';

type Note = Answer<'/jobs/{id}/comments', 'get'>['items'][number];
interface Pending { clientCommentId: string; body: string; visibility: 'everyone' | 'office'; createdAt: string; author: { clientId?: string; name?: string; role?: string } }
export interface AddCommentCommand { type: 'addComment'; jobId: string; clientCommentId: string; body: string; visibility: 'everyone' | 'office' }

const props = defineProps<{
  jobId: string;
  me: Me;
  fetchJson?: (path: string) => Promise<unknown>;
  send?: (cmd: AddCommentCommand) => Promise<{ queued: boolean } | undefined>;
}>();

const PENDING_KEY = 'fieldline.notes.pending';
const PENDING_MAX_AGE_MS = 7 * 24 * 3_600_000;
const MAX_BODY = 5000;

const isOffice = !FIELD_ROLES.includes(props.me.role);
const canWrite = props.me.scopes.includes('jobs:write');
const roleLabel = (role: string | undefined) => { const s = humanize(role); return s.charAt(0).toUpperCase() + s.slice(1); };
const newClientId = () => (crypto.randomUUID ? crypto.randomUUID() : `note-${Date.now()}-${Math.random().toString(36).slice(2)}`);

// Queued notes survive a reload: they stay listed until the server returns them.
function loadPending(): Pending[] {
  try {
    const all = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}') as Record<string, Pending[]>;
    return (all[props.jobId] ?? []).filter((n) => Date.now() - Date.parse(n.createdAt) < PENDING_MAX_AGE_MS);
  } catch { return []; }
}
function savePending(list: Pending[]) {
  try {
    const all = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}') as Record<string, Pending[]>;
    if (list.length) all[props.jobId] = list; else delete all[props.jobId];
    localStorage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch { /* storage full or blocked: pending notes then last until reload */ }
}

const notes = ref<Note[]>([]);
const pending = ref<Pending[]>(loadPending());
const loadError = ref('');
const status = ref('');
const editing = ref<string | null>(null);
const editBody = ref('');
const editError = ref('');
const saving = ref(false);
const text = ref('');
const officeOnly = ref(false);
const posting = ref(false);
const formError = ref('');
let loadSeq = 0;

const visiblePending = computed(() => {
  const known = new Set(notes.value.map((n) => n.clientCommentId).filter(Boolean));
  return pending.value.filter((p) => !known.has(p.clientCommentId));
});

function dropAnswered() {
  if (visiblePending.value.length !== pending.value.length) { pending.value = visiblePending.value; savePending(pending.value); }
}

const mine = (n: Note) => n.author.clientId === props.me.clientId;
const canEdit = (n: Note) => canWrite && mine(n) && Date.now() < Date.parse(n.editableUntil);
const canDelete = (n: Note) => canWrite && (mine(n) || props.me.role === 'admin');

function startEdit(n: Note) { editing.value = n.id; editBody.value = n.body ?? ''; editError.value = ''; }

async function saveEdit(n: Note) {
  const body = editBody.value.trim();
  if (!body) { editError.value = 'A note needs some text.'; return; }
  saving.value = true;
  try {
    const { data } = await api.patch('/comments/{id}', { path: { id: n.id }, body: { body } });
    notes.value = notes.value.map((x) => (x.id === data.id ? data : x));
    editing.value = null;
  } catch (e) {
    editError.value = e instanceof ApiError && e.code === 'edit_window_closed' ? 'Notes can only be edited for 15 minutes after posting.' : problemText(e, 'Could not save the note.');
  } finally { saving.value = false; }
}

async function remove(n: Note) {
  if (!(await confirmDialog({ title: 'Delete this note?', message: 'It will show as "Note deleted".', okLabel: 'Delete note', danger: true }))) return;
  try {
    const { data } = await api.delete('/comments/{id}', { path: { id: n.id } });
    notes.value = notes.value.map((x) => (x.id === data.id ? data : x));
  } catch (e) { status.value = problemText(e, 'Could not delete the note.'); }
}

async function post() {
  const body = text.value.trim();
  formError.value = '';
  if (!body) { formError.value = 'Write a note first.'; return; }
  if (posting.value) return;
  const visibility = isOffice && officeOnly.value ? 'office' : 'everyone';
  const clientCommentId = newClientId();
  posting.value = true;
  try {
    let queued = false;
    if (props.send) {
      const res = await props.send({ type: 'addComment', jobId: props.jobId, clientCommentId, body, visibility });
      if (res?.queued) {
        queued = true;
        pending.value = [...pending.value, { clientCommentId, body, visibility, createdAt: new Date().toISOString(), author: { clientId: props.me.clientId, name: props.me.name, role: props.me.role } }];
        savePending(pending.value);
      }
    } else {
      const { data } = await api.post('/jobs/{id}/comments', { path: { id: props.jobId }, body: { body, visibility, clientCommentId } });
      if (!notes.value.some((x) => x.id === data.id)) notes.value = [...notes.value, data];
    }
    text.value = '';
    officeOnly.value = false;
    if (!props.send || !queued) await refresh();
  } catch (e) {
    formError.value = problemText(e, 'Could not post the note.');
  } finally { posting.value = false; }
}

async function fetchPage(after: string | null): Promise<{ items: Note[]; nextAfter: string | null }> {
  if (props.fetchJson) {
    // The first page is the bare path, so an offline cache can answer it from the sync bundle.
    return (await props.fetchJson(`/jobs/${encodeURIComponent(props.jobId)}/comments${after ? `?after=${encodeURIComponent(after)}` : ''}`)) as { items: Note[]; nextAfter: string | null };
  }
  return (await api.get('/jobs/{id}/comments', { path: { id: props.jobId }, query: after ? { after } : {} })).data;
}

async function refresh() {
  const seq = ++loadSeq;
  try {
    const all: Note[] = [];
    let after: string | null = null;
    for (let page = 0; page < 20; page++) {
      const res = await fetchPage(after);
      all.push(...(res?.items ?? []));
      after = res?.nextAfter ?? null;
      if (!after) break;
    }
    if (seq !== loadSeq) return;
    notes.value = all;
    loadError.value = '';
  } catch (e) {
    if (seq !== loadSeq) return;
    loadError.value = notes.value.length || pending.value.length ? '' : (e instanceof ApiError && e.status === undefined ? 'Notes could not be loaded with no signal.' : problemText(e, 'Notes could not be loaded.'));
  }
  dropAnswered();
}

onMounted(refresh);
defineExpose({ refresh });
</script>

<template>
  <section class="cm section" aria-label="Notes">
    <h3>Notes</h3>
    <ul class="cm-list" aria-live="polite">
      <template v-if="notes.length || visiblePending.length">
        <li v-for="n in notes" :key="n.id" class="cm-note" :class="{ deleted: n.deletedAt, office: !n.deletedAt && n.visibility === 'office' }" :data-id="n.id">
          <div class="cm-meta">
            <span class="cm-author">{{ n.author.name }}</span>
            <span>{{ roleLabel(n.author.role) }}</span>
            <time :datetime="n.createdAt">{{ fmtDateTime(n.createdAt) }}</time>
            <span v-if="n.visibility === 'office'" class="cm-badge office">Office only</span>
            <span v-if="n.editedAt && !n.deletedAt" :title="`Edited ${fmtDateTime(n.editedAt)}`">(edited)</span>
          </div>
          <p v-if="n.deletedAt" class="cm-deleted">Note deleted</p>
          <div v-else-if="editing === n.id" class="cm-edit">
            <textarea v-model="editBody" :maxlength="MAX_BODY" aria-label="Edit note" />
            <div class="cm-actions">
              <button type="button" class="small" @click="editing = null">Cancel</button>
              <button type="button" class="primary small" :disabled="saving" @click="saveEdit(n)">Save changes</button>
            </div>
            <p class="cm-error" role="alert">{{ editError }}</p>
          </div>
          <template v-else>
            <p class="cm-body">{{ n.body }}</p>
            <div v-if="canEdit(n) || canDelete(n)" class="cm-actions">
              <button v-if="canEdit(n)" type="button" class="small" @click="startEdit(n)">Edit note</button>
              <button v-if="canDelete(n)" type="button" class="small" @click="remove(n)">Delete note…</button>
            </div>
          </template>
        </li>
        <li v-for="p in visiblePending" :key="p.clientCommentId" class="cm-note pending" :class="{ office: p.visibility === 'office' }">
          <div class="cm-meta">
            <span class="cm-author">{{ p.author.name ?? me.name }}</span>
            <span>{{ roleLabel(p.author.role ?? me.role) }}</span>
            <time :datetime="p.createdAt">{{ fmtDateTime(p.createdAt) }}</time>
            <span v-if="p.visibility === 'office'" class="cm-badge office">Office only</span>
            <span class="cm-badge pending">Waiting for signal</span>
          </div>
          <p class="cm-body">{{ p.body }}</p>
        </li>
      </template>
      <li v-else-if="!loadError" class="cm-empty">No notes yet. Leave a note for the next crew or the office.</li>
    </ul>
    <p class="cm-error" role="alert">{{ loadError || status }}</p>

    <form v-if="canWrite" class="cm-form" @submit.prevent="post">
      <label :for="`cm-text-${jobId}`">Add a note</label>
      <textarea
        :id="`cm-text-${jobId}`" v-model="text" :maxlength="MAX_BODY" rows="3" placeholder="Write a note"
        @keydown.enter.ctrl.prevent="post" @keydown.enter.meta.prevent="post"
      />
      <div class="cm-form-row">
        <label v-if="isOffice" class="inline" title="Technicians and contractors will not see this note"><input v-model="officeOnly" type="checkbox"> Office only</label>
        <span class="cm-spacer" />
        <button type="submit" class="primary" :disabled="posting">Post note</button>
      </div>
      <p class="cm-error" role="alert">{{ formError }}</p>
    </form>
  </section>
</template>
