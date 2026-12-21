<script setup lang="ts">
// The open job: what to do next, then everything the job has. Reads go through the phone's cache, so a job that was
// opened (or prefetched) before opens with no signal. `load` is also called to refresh in place after any change.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import NotesThread from '@/shared/components/NotesThread.vue';
import type { JsonSchema } from '@/shared/fields';
import { fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';

/** Smooth scrolling, unless the device asks for reduced motion. */
const scrollBehavior = (): ScrollBehavior => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
import type { EvidenceItem } from '@/shared/evidence';
import { BOOKING_FLOW, missingEvidence, myBooking, nextStep, type NowAction, type NowStep } from './flow';
import { editUsage, fillForm, pickAndUpload, reportProblem, runTransition, sendNote, setBookingStatus, tickTask } from './actions';
import { myDepartments, withQueuedTicks } from './checklist';
import { queuedPhotos, storedPhotos } from './gallery';
import * as offline from './offline';
import { closeJob, detail, reqAssignments, reqAttachments, reqDeps, reqForms, reqHistory, reqJob, reqJobType, reqTemplates, reqUsage, state, withQueuedStatus } from './store';
import type { Assignment, Attachment, Dependencies, FormSubmission, FullJob, JobEvent, Task, Template, UsageEntry } from './types';
import { addressText, directionsUrl, fmtTime, isMobile, slaHint } from './util';
import AboutBlock from './AboutBlock.vue';
import ChecklistBlock from './ChecklistBlock.vue';
import FormsBlock from './FormsBlock.vue';
import NowCard from './NowCard.vue';
import PhotosBlock from './PhotosBlock.vue';
import StepsBlock from './StepsBlock.vue';
import UploadButton from './UploadButton.vue';
import UsageBlock from './UsageBlock.vue';

interface Loaded {
  job: FullJob; deps: Dependencies; asg: Assignment[]; usage: UsageEntry[]; atts: Attachment[]; forms: FormSubmission[];
  templates: Template[]; schema: JsonSchema | null; queuedFiles: offline.QueuedUpload[]; history: JobEvent[];
  tasks: Task[]; depts: Set<string>; step: NowStep; queuedCmds: offline.QueuedCommand[];
  stored: EvidenceItem[]; queuedPhotos: EvidenceItem[];
}

const root = ref<HTMLElement | null>(null);
const data = shallowRef<Loaded | null>(null);
const phase = ref<'empty' | 'loading' | 'ready' | 'error'>('empty');
const errorText = ref('');
const notes = ref<{ refresh: () => Promise<void> } | null>(null);
let seq = 0;
let shownJob = '';

// The open job in parts, so a phone shows one thing at a time: the work to do now first, the rest a tap away.
type Part = 'work' | 'photos' | 'forms' | 'notes' | 'more';
const part = ref<Part>('work');
async function showPart(p: Part) {
  part.value = p;
  await nextTick();
  if (isMobile()) document.getElementById('job-parts')?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
}
let release: () => void = () => {};

/** True while the user has something half-typed or chosen in the open job (so a background refresh must not rebuild it). */
function dirty(): boolean {
  if (document.querySelector('dialog[open]')) return true;
  const el = root.value;
  if (!el) return false;
  const active = document.activeElement as (HTMLInputElement | null);
  return [...el.querySelectorAll<HTMLInputElement>('input, select, textarea')].some((i) => (i.type === 'file' ? !!i.files?.length : i.type !== 'checkbox' && i.type !== 'radio' && i.value !== '' && i.tagName !== 'SELECT'))
    || (!!active && el.contains(active) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName) && !['checkbox', 'radio', 'file'].includes(active.type));
}

async function load(jobId: string, opts: { quiet?: boolean; usageId?: string }) {
  const quiet = !!opts.quiet;
  const mine = ++seq;
  const el = root.value;
  const scroll = el?.scrollTop ?? 0;
  if (!quiet) {
    phase.value = 'loading';
    if (el) el.scrollTop = 0;
    if (isMobile()) { el?.scrollIntoView({ block: 'start' }); window.scrollTo(0, 0); }
  }
  try {
    const [job, deps, asg, usage, atts, forms] = await Promise.all([
      reqJob(jobId).then((r) => r.data as FullJob),
      reqDeps(jobId).then((r) => r.data),
      reqAssignments(jobId).then((r) => withQueuedStatus(r.data.items)),
      reqUsage(jobId).then((r) => r.data.items),
      reqAttachments(jobId).then((r) => r.data.items),
      reqForms(jobId).then((r) => r.data.items),
    ]);
    const templates = (await reqTemplates(job.jobType)).data.items;
    const schema = await reqJobType(job.jobType).then((r) => (r.data.customFieldSchema ?? null) as JsonSchema | null).catch(() => null);
    const queuedFiles = await offline.queuedUploads(jobId).catch(() => []);
    const history = await reqHistory(jobId).then((r) => r.data.events).catch(() => []);
    if (mine !== seq) return;
    if (quiet && dirty()) return;
    if (jobId !== shownJob) { shownJob = jobId; part.value = 'work'; }
    if (opts.usageId) part.value = 'more';
    const tasks = withQueuedTicks(job.tasks ?? []);
    const depts = myDepartments(state.me, state.myCrews);
    const booking = myBooking(asg, new Set(state.myCrews.map((c) => c.id)));
    const queuedCmds = offline.pendingFor(job.id);
    const step = nextStep({ job, booking, tasks, depts, templates, forms, queued: queuedCmds, schema });
    release();
    const q = queuedPhotos(queuedFiles);
    release = q.release;
    data.value = { job, deps, asg, usage, atts, forms, templates, schema, queuedFiles, history, tasks, depts, step, queuedCmds, stored: storedPhotos(atts, state.me!), queuedPhotos: q.items };
    phase.value = 'ready';
    await nextTick();
    if (quiet && root.value) root.value.scrollTop = scroll;
    void notes.value?.refresh();
    if (opts.usageId) {
      const row = root.value?.querySelector(`[data-usage-id="${opts.usageId}"]`);
      const entry = usage.find((u) => u.id === opts.usageId);
      if (row) { row.classList.add('hl'); row.scrollIntoView({ block: 'center', behavior: scrollBehavior() }); }
      if (entry?.status === 'rejected') editUsage(job, entry);
    }
  } catch (err) {
    if (mine !== seq || quiet) return;
    errorText.value = describeError(err);
    phase.value = 'error';
  }
}

function cancel() { seq++; shownJob = ''; phase.value = 'empty'; data.value = null; }

onMounted(() => { detail.value = { load, cancel, dirty }; });
onBeforeUnmount(() => { if (detail.value?.load === load) detail.value = null; release(); });

/** Does what the Now card offers. */
async function runNow(action: NowAction) {
  const d = data.value;
  if (!d) return;
  switch (action.type) {
    case 'booking': return setBookingStatus(action.booking, action.to, d.job.id);
    case 'form': return fillForm(d.job, action.template);
    case 'transition': return runTransition(d.job, action.t, d.schema);
    case 'file': return pickAndUpload(d.job, action.fileKind, action.tag ?? '', action.fileKind === 'photo');
    case 'checklist': {
      part.value = 'work';
      await nextTick();
      const list = document.getElementById('checklist');
      list?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
      list?.querySelector<HTMLInputElement>('input:not(:checked):not(:disabled)')?.focus({ preventScroll: true });
      return undefined;
    }
    default: return undefined;
  }
}

const jobClosed = computed(() => ['done', 'cancelled'].includes(data.value?.job.stage.category ?? ''));
const dirHref = computed(() => (data.value ? directionsUrl(data.value.job) : null));
const sla = computed(() => (data.value ? slaHint(data.value.job) : null));
const contact = computed(() => {
  const c = data.value?.job.siteContact;
  if (!c || !(c.name || c.phone || c.notes)) return null;
  return { ...c, tel: typeof c.phone === 'string' ? c.phone.replace(/[^\d+]/g, '') : '' };
});
const waiting = computed(() => (data.value ? { cmds: data.value.queuedCmds, files: data.value.queuedFiles } : { cmds: [], files: [] }));
const depInfo = computed(() => {
  const deps = data.value?.deps;
  if (!deps) return null;
  const waitingOn = deps.dependsOn.filter((d) => !d.satisfied);
  const next = deps.blocking.filter((d) => d.category === 'open' || d.category === 'active');
  return { waitingOn, ready: !waitingOn.length && deps.dependsOn.length > 0, next, any: waitingOn.length || deps.dependsOn.length || next.length };
});
const missing = computed(() => (data.value ? missingEvidence(data.value.job, data.value.templates) : []));
const fetchNotes = async (path: string) => (await offline.cachedGet(`comments:${path}`, () => offline.getPath(path))).data;
const crewName = (id: string) => state.crews.find((c) => c.id === id)?.name ?? 'Crew';
const liveAsg = computed(() => (data.value?.asg ?? []).filter((a) => a.status !== 'cancelled'));
// Only a clock that is close or past gets a coloured line; otherwise it sits quietly in the job's subtitle.
const slaUrgent = computed(() => (sla.value && sla.value.cls !== 'sla' ? sla.value : null));
const subtitle = computed(() => {
  const j = data.value?.job;
  if (!j) return '';
  // The stage is the office's workflow; the crew's own visit (on my way, on site) is shown next to it so a check-in is seen here.
  const visit = { en_route: 'You are on your way', on_site: 'You are checked in' }[myBooking(data.value?.asg ?? [], new Set(state.myCrews.map((c) => c.id)))?.status ?? ''];
  return [j.number, humanize(j.jobType), j.stage.name, visit, sla.value && !slaUrgent.value ? sla.value.text : null].filter(Boolean).join(' · ');
});
/** Dispatch's note on my crew's booking ("customer home after 8:30"): worth seeing before tapping On my way. */
const bookingNote = computed(() => {
  const mine = new Set(state.myCrews.map((c) => c.id));
  return liveAsg.value.find((a) => mine.has(a.crewId) && a.notes)?.notes ?? '';
});
const nPhotos = computed(() => (data.value ? data.value.stored.length + data.value.queuedPhotos.length : 0));
const parts = computed(() => {
  const d = data.value;
  const work = d ? missing.value.length + d.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled' && d.depts.has(t.department)).length : 0;
  return [
    { key: 'work', label: 'Work', badge: work || null },
    { key: 'photos', label: 'Photos', badge: nPhotos.value || null },
    { key: 'forms', label: 'Forms', badge: d?.forms.length || null },
    { key: 'notes', label: 'Notes', badge: null },
    { key: 'more', label: 'More', badge: null },
  ] as { key: Part; label: string; badge: number | null }[];
});
function onPartKey(e: KeyboardEvent) {
  const keys = parts.value.map((p) => p.key);
  const i = keys.indexOf(part.value);
  const j = e.key === 'ArrowRight' ? (i + 1) % keys.length : e.key === 'ArrowLeft' ? (i - 1 + keys.length) % keys.length : -1;
  if (j < 0) return;
  e.preventDefault();
  part.value = keys[j]!;
  void nextTick(() => document.getElementById(`part-tab-${keys[j]}`)?.focus());
}
</script>

<template>
  <section id="detail" ref="root" class="detail" aria-live="polite">
    <div v-if="phase === 'empty'" class="empty">Pick a job to see what's needed next.</div>
    <template v-else-if="phase === 'loading'">
      <button type="button" class="small back" @click="closeJob">← Jobs</button>
      <p class="loading">Loading…</p>
    </template>
    <template v-else-if="phase === 'error'">
      <button type="button" class="small back" @click="closeJob">← Jobs</button>
      <p class="error">{{ errorText }}</p>
    </template>
    <template v-else-if="data">
      <button type="button" class="small back" @click="closeJob">← Jobs</button>
      <header class="job-head">
        <div class="job-title-row">
          <h2>{{ data.job.title }}</h2>
          <MoreMenu v-if="!jobClosed" text="Actions" label="Job actions">
            <button type="button" role="menuitem" @click="reportProblem(data.job)">Report a problem…</button>
          </MoreMenu>
        </div>
        <p class="job-sub">{{ subtitle }}</p>
        <p v-if="addressText(data.job.address)" class="job-addr">{{ addressText(data.job.address) }}</p>
        <p v-if="slaUrgent || data.job.priority === 'emergency' || data.job.priority === 'high'" class="card-flags">
          <span v-if="data.job.priority === 'emergency'" class="flag flag-bad">Emergency</span>
          <span v-else-if="data.job.priority === 'high'" class="flag flag-warn">High priority</span>
          <span v-if="slaUrgent" class="flag" :class="slaUrgent.cls.includes('over') ? 'flag-bad' : 'flag-warn'">{{ slaUrgent.text }}</span>
        </p>
      </header>

      <div v-if="dirHref || contact?.tel" class="quick-row">
        <a v-if="dirHref" class="btn big" :href="dirHref" target="_blank" rel="noopener">Directions</a>
        <a v-if="contact?.tel" class="btn big" :href="`tel:${contact.tel}`" :aria-label="`Call ${contact.name || 'the site contact'} on ${contact.phone}`">Call {{ contact.name ? contact.name.split(' ')[0] : 'site' }}</a>
      </div>
      <NowCard :step="data.step" :run="runNow" />

      <p v-if="contact && (contact.notes || (contact.name && !contact.tel))" class="site-note">
        <strong>{{ contact.name || 'Site' }}:</strong> {{ contact.notes || contact.phone }}
      </p>

      <p v-if="bookingNote" class="site-note"><strong>Dispatch:</strong> {{ bookingNote }}</p>

      <section v-if="waiting.cmds.length || waiting.files.length" class="waiting-box" aria-label="Waiting for signal">
        <p><strong>Saved on this phone</strong> · sent automatically when you have signal.</p>
        <ul class="waiting">
          <li v-for="c in waiting.cmds" :key="c.id">{{ c.label ?? humanize(c.type) }}</li>
          <li v-for="f in waiting.files" :key="f.id">{{ f.kind === 'photo' ? 'Photo' : humanize(f.kind) }} {{ f.name }}</li>
        </ul>
      </section>

      <div v-if="depInfo?.waitingOn.length" class="blocker">Can't start yet: waiting on {{ depInfo.waitingOn.map((d) => `${d.number} (${humanize(d.jobType)}, ${d.category === 'cancelled' ? 'cancelled' : 'in progress'})`).join(', ') }}.</div>

      <div id="job-parts" class="part-tabs" role="tablist" aria-label="Job sections" @keydown="onPartKey">
        <button
          v-for="p in parts" :id="`part-tab-${p.key}`" :key="p.key" type="button" role="tab" :aria-selected="part === p.key"
          :aria-controls="`part-${p.key}`" :tabindex="part === p.key ? 0 : -1" @click="showPart(p.key)"
        >{{ p.label }}<span v-if="p.badge" class="count">{{ p.badge }}</span></button>
      </div>

      <div v-show="part === 'work'" id="part-work" class="part" role="tabpanel" aria-labelledby="part-tab-work">
        <AboutBlock :job="data.job" :schema="data.schema" :history="data.history" part="brief" />
        <div v-if="depInfo?.ready || depInfo?.next.length">
          <div v-if="depInfo.ready" class="ready">Everything this job depends on is done.</div>
          <p v-if="depInfo.next.length" class="muted small">Next in line once this is done: {{ depInfo.next.map((d) => `${d.number} (${humanize(d.jobType)})`).join(', ') }}.</p>
        </div>
        <ChecklistBlock :tasks="data.tasks" :depts="data.depts" @tick="(t, done) => tickTask(data!.job, t, done)" />
        <section v-if="missing.length" class="card-block">
          <header><h3>Still missing</h3></header>
          <div v-for="(e, i) in missing" :key="i" class="missing">
            <template v-if="e.kind === 'form'">
              <span>{{ e.template?.name ?? humanize(e.key) }} <span class="muted">· for “{{ e.step.name }}”</span></span>
              <button v-if="e.template" type="button" class="big" @click="fillForm(data.job, e.template)">Fill “{{ e.template.name }}”</button>
              <span v-else class="muted">No form available for this job type</span>
            </template>
            <template v-else>
              <span>{{ e.message }}{{ e.required ? '' : ` (${humanize(e.fileKind)}${e.tag ? ` tagged “${e.tag}”` : ''})` }} <span class="muted">· for “{{ e.step.name }}”</span></span>
              <UploadButton :job="data.job" :kind="e.fileKind" :tag="e.tag" :label="e.fileKind === 'photo' ? 'Take photo' : `Add ${humanize(e.fileKind)}`" :camera="e.fileKind === 'photo'" />
            </template>
          </div>
        </section>
        <StepsBlock :job="data.job" :schema="data.schema" :queued="data.queuedCmds" />
        <!-- Shown by CSS only when it is the panel's sole element: no checklist, nothing missing, no steps. -->
        <p class="empty work-empty">Nothing to do on this job yet. Notes and photos are in the other tabs.</p>
      </div>

      <div v-show="part === 'photos'" id="part-photos" class="part" role="tabpanel" aria-labelledby="part-tab-photos">
        <PhotosBlock :job="data.job" :atts="data.atts" :stored="data.stored" :queued="data.queuedPhotos" :queued-files="data.queuedFiles" />
      </div>
      <div v-show="part === 'forms'" id="part-forms" class="part" role="tabpanel" aria-labelledby="part-tab-forms">
        <FormsBlock :job="data.job" :forms="data.forms" :templates="data.templates" />
      </div>
      <div v-show="part === 'notes'" id="part-notes" class="part" role="tabpanel" aria-labelledby="part-tab-notes">
        <section id="notes-thread" class="card-block" aria-label="Notes">
          <div><NotesThread :key="data.job.id" ref="notes" :job-id="data.job.id" :me="state.me!" :fetch-json="fetchNotes" :send="(cmd) => sendNote(data!.job, cmd)" /></div>
        </section>
      </div>

      <div v-show="part === 'more'" id="part-more" class="part" role="tabpanel" aria-labelledby="part-tab-more">
        <section v-if="contact" class="card-block">
          <header><h3>Site contact</h3></header>
          <div class="contact-row">
            <div>
              <strong>{{ contact.name || 'Contact' }}</strong>
              <div v-if="contact.phone" class="muted small">{{ contact.phone }}</div>
            </div>
          </div>
          <p v-if="contact.notes" class="job-notes">{{ contact.notes }}</p>
        </section>
        <AboutBlock :job="data.job" :schema="data.schema" :history="data.history" part="rest" />
        <section class="card-block">
          <header><h3>Crew booking</h3></header>
          <div v-if="liveAsg.length" class="bookings">
            <div v-for="a in liveAsg" :key="a.id" class="booking-row">
              <div>
                <strong>{{ crewName(a.crewId) }}</strong>
                <div class="muted small">{{ fmtDateTime(a.windowStart) }} – {{ fmtTime(a.windowEnd) }} · {{ humanize(a.status) }}</div>
                <p v-if="a.notes" class="job-notes">{{ a.notes }}</p>
              </div>
              <button v-if="BOOKING_FLOW[a.status]" class="big" type="button" @click="setBookingStatus(a, BOOKING_FLOW[a.status]!.to, data.job.id)">{{ BOOKING_FLOW[a.status]!.label }}</button>
            </div>
          </div>
          <p v-else class="muted">Not booked yet. Dispatch will book a crew.</p>
        </section>
        <UsageBlock :job="data.job" :usage="data.usage" :queued="data.queuedCmds" />
      </div>
    </template>
  </section>
</template>
