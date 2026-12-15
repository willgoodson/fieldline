<script setup lang="ts">
// "Subscribe in your calendar": the secret read-only iCalendar link of a crew, person or department, with Copy,
// Open in calendar app, and ways to replace or turn off a link that was shared by mistake.
import { onMounted, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import { copyText } from '@/shared/clipboard';
import { confirmDialog } from '@/shared/dialogs';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import AppDialog from './AppDialog.vue';

type Feed = Answer<'/calendar-feeds', 'post'>;

const props = defineProps<{ scope: 'crew' | 'person' | 'department'; scopeId: string; name: string; self?: boolean }>();
const emit = defineEmits<{ close: [] }>();

const feed = ref<Feed | null>(null);
const error = ref('');
const busy = ref(false);

async function load() {
  error.value = '';
  try {
    feed.value = (await api.post('/calendar-feeds', { body: { scope: props.scope, scopeId: props.scopeId } })).data;
  } catch (err) { error.value = describeError(err); }
}
onMounted(load);

async function copy() {
  if (feed.value && await copyText(feed.value.url)) toast('Calendar link copied');
  else toast('Could not copy. Select the link and copy it instead.', 'err');
}

async function rotate() {
  if (!feed.value || !await confirmDialog({
    title: 'Make a new calendar link?', message: 'The current link stops working at once. Everyone who subscribed to it has to subscribe again.', okLabel: 'Make new link', danger: true,
  })) return;
  busy.value = true;
  try {
    feed.value = (await api.post('/calendar-feeds/{id}/rotate', { path: { id: feed.value.id } })).data;
    toast('New link made. The old one no longer works.');
  } catch (err) { error.value = describeError(err); } finally { busy.value = false; }
}

async function turnOff() {
  if (!feed.value || !await confirmDialog({
    title: 'Turn off this calendar link?', message: 'Calendars subscribed to it stop updating. You can get a new link later.', okLabel: 'Turn off link', danger: true,
  })) return;
  busy.value = true;
  try {
    await api.delete('/calendar-feeds/{id}', { path: { id: feed.value.id } });
    toast('Calendar link turned off');
    emit('close');
  } catch (err) { error.value = describeError(err); } finally { busy.value = false; }
}
</script>

<template>
  <AppDialog open class="calendar-dialog" :title="self ? 'Subscribe in your calendar' : `Calendar link: ${name}`" @close="emit('close')">
    <div class="calendar-link">
      <p class="muted small">
        {{ self ? 'Your bookings' : `${name}'s bookings` }} in Google Calendar, Outlook or Apple Calendar. The calendar is read only and
        updates by itself; most apps check every few hours.
      </p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <template v-if="feed">
        <code class="calendar-url">{{ feed.url }}</code>
        <p class="calendar-warning small">Anyone with this link can see these bookings. Share it only with people who should.</p>
        <details class="small">
          <summary>How to add it</summary>
          <ul>
            <li><strong>Phone or Mac:</strong> Open in calendar app.</li>
            <li><strong>Google Calendar:</strong> Other calendars, +, From URL, then paste the link.</li>
            <li><strong>Outlook:</strong> Add calendar, Subscribe from web, then paste the link.</li>
          </ul>
        </details>
        <menu class="actions">
          <button type="button" @click="emit('close')">Close</button>
          <a class="button-link" :href="feed.webcalUrl">Open in calendar app</a>
          <button type="button" class="primary" @click="copy">Copy link</button>
        </menu>
        <details class="small">
          <summary>Shared it by mistake?</summary>
          <p class="muted">Make a new link, or turn this one off. The old link stops working at once.</p>
          <menu class="actions start">
            <button type="button" class="small" :disabled="busy" @click="rotate">Make a new link…</button>
            <button type="button" class="small danger" :disabled="busy" @click="turnOff">Turn off link…</button>
          </menu>
        </details>
      </template>
      <p v-else-if="!error" class="loading muted small">Getting the link…</p>
      <menu v-if="!feed" class="actions"><button type="button" @click="emit('close')">Close</button></menu>
    </div>
  </AppDialog>
</template>

<style scoped>
.calendar-link { display: grid; gap: var(--stack); }
.calendar-link p { margin: 0; }
.calendar-url { display: block; background: var(--subtle); border: 1px solid var(--line); border-radius: 6px; padding: 8px; font-size: 12px; word-break: break-all; user-select: all; color: var(--ink); }
.calendar-warning { background: var(--warn-bg); color: var(--warn-ink); border: 1px solid var(--warn-line); border-radius: 6px; padding: 8px 12px; }
.calendar-link details > p, .calendar-link details > menu { margin-top: 8px; }
.calendar-link ul { margin: 8px 0 0; padding-left: 18px; display: grid; gap: 4px; }
.calendar-link menu { margin-top: 0; }
.actions.start { justify-content: flex-start; }
</style>
