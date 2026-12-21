<script setup lang="ts">
// The job's site: address, who to call and how to get in, the description, and (for people who may) the edit form.
// The map sits beside it; dates, the pin's coordinates and the workflow version are under "More about this job".
import { computed, nextTick, reactive, ref } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { addressText, cap, fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import JobMap from '../JobMap.vue';
import { type Abilities, type FullJob } from '../util';

const props = defineProps<{ job: FullJob; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();

type LonLat = [number, number];
const ADDRESS_KEYS = [['line1', 'Street'], ['line2', 'Unit / building'], ['city', 'City'], ['state', 'State'], ['postcode', 'ZIP / postcode']] as const;

const editing = ref(false);
const findNote = ref('');
const finding = ref(false);
const editForm = ref<HTMLFormElement | null>(null);
const error = ref('');
const pin = ref<LonLat | null>(null);
const pinTouched = ref(false);
const form = reactive({
  title: '', priority: 'normal', description: '',
  addr: {} as Record<string, string>,
  contact: { name: '', phone: '', notes: '' },
});

const contact = computed(() => {
  const c = props.job.siteContact;
  return c && (c.name || c.phone || c.notes) ? c : null;
});
const isPoint = computed(() => !props.job.location || props.job.location.type === 'Point');
const jobPin = computed<LonLat | null>(() => (props.job.location?.type === 'Point' ? ([...(props.job.location.coordinates as LonLat)] as LonLat) : null));
const shownPin = computed(() => (editing.value ? pin.value : jobPin.value));
const pinHint = computed(() => {
  if (findNote.value) return findNote.value;
  if (!isPoint.value) return 'This job\'s location is a line or area from GIS; it is not changed here.';
  if (!pinTouched.value) return 'Drag the pin, or click the map to move it.';
  return pin.value ? `Pin at ${pin.value[1].toFixed(5)}, ${pin.value[0].toFixed(5)}. Drag it or click the map to move it.` : 'No pin. Click the map to place one.';
});
const pinText = computed(() => {
  const loc = props.job.location;
  if (!loc) return null;
  return loc.type === 'Point' ? `${(loc.coordinates as LonLat)[1].toFixed(5)}, ${(loc.coordinates as LonLat)[0].toFixed(5)}` : `${humanize(loc.type)} (drawn in GIS)`;
});

function startEdit() {
  const j = props.job;
  form.title = j.title;
  form.priority = j.priority;
  form.description = j.description ?? '';
  form.addr = Object.fromEntries(ADDRESS_KEYS.map(([k]) => [k, String((j.address as Record<string, unknown> | null)?.[k] ?? '')]));
  form.contact = { name: j.siteContact?.name ?? '', phone: j.siteContact?.phone ?? '', notes: j.siteContact?.notes ?? '' };
  pin.value = jobPin.value;
  pinTouched.value = false;
  error.value = '';
  findNote.value = '';
  editing.value = true;
}
/** Opens the editor at the address (from "Add location…" in Next step) and puts the cursor in the street field. */
async function startLocation() {
  if (!editing.value) startEdit();
  await nextTick();
  editForm.value?.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  editForm.value?.querySelector<HTMLInputElement>('[name="addr_line1"]')?.focus({ preventScroll: true });
}
defineExpose({ startLocation });

/** Looks the typed address up (GET /geocode) and drops the pin on the best match; the map can still be clicked to adjust. */
async function findOnMap() {
  const q = ADDRESS_KEYS.map(([k]) => (form.addr[k] ?? '').trim()).filter(Boolean).join(', ');
  if (!q) {
    findNote.value = 'Type a street address first, or click the map to place the pin.';
    editForm.value?.querySelector<HTMLInputElement>('[name="addr_line1"]')?.focus();
    return;
  }
  finding.value = true;
  try {
    const { data } = await api.get('/geocode', { query: { q } });
    const hit = data.items[0];
    if (!hit) { findNote.value = 'No match for that address. Click the map to place the pin.'; return; }
    setPin([Number(hit.lon.toFixed(6)), Number(hit.lat.toFixed(6))]);
    findNote.value = `Pinned at ${hit.label}${hit.exact ? '' : ' (street only: drag the pin onto the house)'}. Drag it or click the map to move it.`;
  } catch (err) { findNote.value = describeError(err); } finally { finding.value = false; }
}
function stopEdit() { editing.value = false; }
function setPin(p: LonLat | null) { pin.value = p; pinTouched.value = true; findNote.value = ''; }

async function save() {
  const job = props.job;
  const patch: Record<string, unknown> = {};
  const title = form.title.trim();
  if (title !== job.title) patch.title = title;
  if (form.priority !== job.priority) patch.priority = form.priority;
  const description = form.description.trim() || null;
  if (description !== (job.description ?? null)) patch.description = description;
  // Address: the known keys from the form; other keys the job already had are kept.
  const address: Record<string, unknown> = { ...(job.address ?? {}) };
  for (const [k] of ADDRESS_KEYS) {
    const v = (form.addr[k] ?? '').trim();
    if (v) address[k] = v; else delete address[k];
  }
  const nextAddress = Object.keys(address).length ? address : null;
  if (JSON.stringify(nextAddress) !== JSON.stringify(job.address ?? null)) patch.address = nextAddress;
  const contact = { name: form.contact.name.trim() || null, phone: form.contact.phone.trim() || null, notes: form.contact.notes.trim() || null };
  const nextContact = contact.name || contact.phone || contact.notes ? contact : null;
  if (JSON.stringify(nextContact) !== JSON.stringify(job.siteContact ?? null)) patch.siteContact = nextContact;
  if (isPoint.value) {
    const before = job.location?.coordinates ?? null;
    const after = pin.value ?? null;
    if (JSON.stringify(before) !== JSON.stringify(after)) patch.location = after ? { type: 'Point', coordinates: after } : null;
  }
  if (!Object.keys(patch).length) { stopEdit(); return; }
  try {
    await api.patch('/jobs/{id}', { path: { id: job.id }, body: patch, headers: ifMatch(job.version) });
    toast(`${job.number}: saved`);
    stopEdit();
  } catch (err) {
    if ((err as { status?: number }).status === 412) {
      toast('Someone changed this job while you had it open. Showing the latest; please try again.', 'err');
      stopEdit();
    } else { error.value = describeError(err); return; }
  }
  emit('changed');
}
</script>

<template>
  <CardSection title="Site">
    <template v-if="can.editJob && !editing" #actions><button type="button" class="link-button small" @click="startEdit">Edit job</button></template>
    <div class="job-split">
      <div>
        <div v-show="!editing" id="job-info" class="job-info">
          <p class="site-address">{{ addressText(job.address) }}<span v-if="!addressText(job.address)" class="muted">No address</span></p>
          <div v-if="contact" class="site-contact">
            <p>
              <strong v-if="contact.name">{{ contact.name }}</strong>
              <a v-if="contact.phone" class="phone" :href="`tel:${contact.phone.replace(/[^\d+]/g, '')}`">{{ contact.phone }}</a>
            </p>
            <p v-if="contact.notes" class="pre access">{{ contact.notes }}</p>
          </div>
          <p v-else class="muted">No site contact.</p>
          <template v-if="job.description">
            <h4>Description</h4>
            <p class="job-description pre">{{ job.description }}</p>
          </template>
          <details class="sub more-about">
            <summary>More about this job</summary>
            <dl class="kv">
              <dt>Map pin</dt><dd>{{ pinText }}<span v-if="!pinText" class="muted">Not placed yet</span></dd>
              <dt>Created</dt><dd>{{ fmtDateTime(job.createdAt) }}</dd>
              <dt>Updated</dt><dd>{{ fmtDateTime(job.updatedAt) }}</dd>
              <dt>Workflow</dt><dd>{{ humanize(job.workflow.key) }} v{{ job.workflow.version }}</dd>
            </dl>
          </details>
        </div>
        <form v-if="editing" id="job-edit" ref="editForm" class="job-edit" @submit.prevent="save">
          <label>Title <input v-model="form.title" name="title" required maxlength="300"></label>
          <label>Priority
            <select v-model="form.priority" name="priority"><option v-for="p in ['emergency', 'high', 'normal', 'low']" :key="p" :value="p">{{ cap(p) }}</option></select>
          </label>
          <label>Description <textarea v-model="form.description" name="description" rows="4" maxlength="10000" /></label>
          <fieldset>
            <legend>Address</legend>
            <div class="addr-grid"><label v-for="[k, label] in ADDRESS_KEYS" :key="k">{{ label }} <input v-model="form.addr[k]" :name="`addr_${k}`"></label></div>
          </fieldset>
          <fieldset>
            <legend>Site contact</legend>
            <div class="addr-grid">
              <label>Name <input v-model="form.contact.name" name="contact_name" maxlength="200"></label>
              <label>Phone <input v-model="form.contact.phone" name="contact_phone" type="tel" maxlength="50"></label>
            </div>
            <label>Access notes <textarea v-model="form.contact.notes" name="contact_notes" rows="2" maxlength="2000" placeholder="Gate code, dog, which door…" /></label>
          </fieldset>
          <p v-if="isPoint" class="pin-find"><button type="button" class="small" :disabled="finding" @click="findOnMap">{{ finding ? 'Finding…' : 'Find address on map' }}</button></p>
          <p id="pin-hint" class="muted small" aria-live="polite">{{ pinHint }}</p>
          <p id="edit-error" class="error" role="alert">{{ error }}</p>
          <menu>
            <button v-if="isPoint" id="remove-pin" type="button" @click="setPin(null)">Remove pin</button>
            <button type="button" @click="stopEdit">Cancel</button>
            <button type="submit" class="primary">Save changes</button>
          </menu>
        </form>
      </div>
      <div class="map-box"><JobMap :location="job.location" :pin="shownPin" :editing="editing" @update:pin="setPin" /></div>
    </div>
  </CardSection>
</template>
