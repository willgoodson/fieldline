<script setup lang="ts">
// Photos (stored, and the ones still on this phone), other files, and the buttons that add more.
import { computed } from 'vue';
import { api } from '@/shared/api';
import PhotoGrid from '@/shared/components/PhotoGrid.vue';
import { confirmDialog } from '@/shared/dialogs';
import { urlFor, type EvidenceItem } from '@/shared/evidence';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { discardUpload, isNetworkError } from './offline';
import { openJob } from './store';
import type { Attachment } from './types';
import UploadButton from './UploadButton.vue';
import { otherFiles } from './gallery';

const props = defineProps<{ job: { id: string; number: string }; atts: Attachment[]; stored: EvidenceItem[]; queued: EvidenceItem[] }>();
const files = computed(() => otherFiles(props.atts));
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

async function openFile(a: Attachment) {
  try {
    window.open(await urlFor({ id: a.id }), '_blank', 'noopener');
  } catch (err) {
    toast(isNetworkError(err) ? 'No signal. Files open once you have signal.' : describeError(err), 'err');
  }
}
</script>

<template>
  <section class="card-block">
    <header>
      <h3>Photos &amp; files</h3>
      <span v-if="count" class="muted small">{{ count }} photo{{ count === 1 ? '' : 's' }}</span>
    </header>
    <PhotoGrid v-if="count" :attachments="stored" :local="queued" :remove="remove" />
    <p v-else class="muted">No photos yet.</p>
    <ul v-if="files.length" class="file-list">
      <li v-for="a in files" :key="a.id">
        <button type="button" class="file" @click="openFile(a)">
          {{ a.kind === 'photo' ? '📷' : '📄' }} {{ a.filename }}<span v-if="a.tags.length" class="muted small"> {{ a.tags.join(', ') }}</span>
        </button>
      </li>
    </ul>
    <div class="upload-row">
      <UploadButton :job="job" kind="photo" label="Take photo" camera primary />
      <UploadButton :job="job" kind="as_built" label="Add as-built" />
      <UploadButton :job="job" kind="document" label="Add document" />
    </div>
  </section>
</template>
