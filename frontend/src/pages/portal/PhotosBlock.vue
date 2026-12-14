<script setup lang="ts">
// Photos (stored, and the ones still on this phone), other files, and the buttons that add more.
import { computed } from 'vue';
import { api } from '@/shared/api';
import PhotoGrid from '@/shared/components/PhotoGrid.vue';
import { confirmDialog } from '@/shared/dialogs';
import { urlFor, type EvidenceItem } from '@/shared/evidence';
import { fmtBytes, typeLabel } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { deleteFile } from './actions';
import { discardUpload, isNetworkError, type QueuedUpload } from './offline';
import { openJob, state } from './store';
import type { Attachment } from './types';
import UploadButton from './UploadButton.vue';
import { otherFiles } from './gallery';

const props = defineProps<{ job: { id: string; number: string }; atts: Attachment[]; stored: EvidenceItem[]; queued: EvidenceItem[]; queuedFiles: QueuedUpload[] }>();
const files = computed(() => otherFiles(props.atts));
/** Documents still on this phone (queued photos are in the grid). */
const waiting = computed(() => props.queuedFiles.filter((u) => !(u.kind === 'photo' && (u.type ?? '').startsWith('image/'))));
const nDocs = computed(() => files.value.length + waiting.value.length);
const count = computed(() => props.stored.length + props.queued.length);

async function remove(item: EvidenceItem): Promise<boolean> {
  const ok = await confirmDialog({
    title: item.queued ? 'Remove this photo from the phone?' : 'Delete this photo?',
    message: item.queued
      ? 'It was never uploaded, so it is gone for good once removed.'
      : 'It no longer counts as evidence for this job. The office can still see that it was deleted.',
    okLabel: item.queued ? 'Remove photo' : 'Delete photo',
    danger: true,
  });
  if (!ok) return false;
  try {
    if (item.queued) await discardUpload(String(item.id));
    else await api.delete('/attachments/{id}', { path: { id: String(item.id) } });
    toast(item.queued ? 'Photo removed from this phone' : 'Photo deleted');
    void openJob(props.job.id, { quiet: true });
    return true;
  } catch (err) {
    toast(isNetworkError(err) ? 'No signal. Delete the photo once you have signal.' : describeError(err), 'err');
    return false;
  }
}

async function removeWaiting(u: QueuedUpload) {
  if (!await confirmDialog({ title: `Remove ${u.name} from the phone?`, message: 'It was never uploaded, so it is gone for good once removed.', okLabel: 'Remove file', danger: true })) return;
  await discardUpload(u.id);
  toast('File removed from this phone');
  void openJob(props.job.id, { quiet: true });
}

async function openFile(a: Attachment) {
  try {
    // A link click, not window.open: phones block a popup opened after the await, and the file arrives as a download.
    Object.assign(document.createElement('a'), { href: await urlFor({ id: a.id }), download: a.filename, rel: 'noopener' }).click();
  } catch (err) {
    toast(isNetworkError(err) ? 'No signal. Files open once you have signal.' : describeError(err), 'err');
  }
}
</script>

<template>
  <section class="card-block">
    <header>
      <h3>Photos &amp; documents</h3>
      <span v-if="count || nDocs" class="muted small">{{ count }} photo{{ count === 1 ? '' : 's' }}{{ nDocs ? `, ${nDocs} document${nDocs === 1 ? '' : 's'}` : '' }}</span>
    </header>
    <PhotoGrid v-if="count" :attachments="stored" :local="queued" :remove="remove" />
    <p v-else-if="!nDocs" class="empty">No photos or documents yet.</p>
    <ul v-if="nDocs" class="file-list">
      <li v-for="u in waiting" :key="u.id">
        <span class="file">📄 {{ u.name }}<span class="muted small"> {{ [typeLabel(u.type), fmtBytes(u.blob.size), 'Waiting to upload'].filter(Boolean).join(' · ') }}</span></span>
        <button type="button" class="small danger" :aria-label="`Remove ${u.name}`" @click="removeWaiting(u)">Remove file…</button>
      </li>
      <li v-for="a in files" :key="a.id">
        <button type="button" class="file" @click="openFile(a)">
          {{ a.kind === 'photo' ? '📷' : '📄' }} {{ a.filename }}<span class="muted small"> {{ [typeLabel(a.contentType), fmtBytes(a.sizeBytes), ...a.tags].filter(Boolean).join(' · ') }}</span>
        </button>
        <button v-if="a.uploadedBy === state.me?.clientId" type="button" class="small danger" :aria-label="`Delete ${a.filename}`" @click="deleteFile(job, a)">Delete file…</button>
      </li>
    </ul>
    <div class="upload-row">
      <UploadButton :job="job" kind="photo" label="Take photo" camera primary />
      <UploadButton :job="job" kind="as_built" label="Add as-built" />
      <UploadButton :job="job" kind="document" label="Add document" />
    </div>
  </section>
</template>
