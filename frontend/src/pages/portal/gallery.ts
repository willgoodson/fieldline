// Photos on a job: stored photos and photos still waiting on this phone as items for the shared photo grid, and
// downscaling before upload so photos go up quickly on a weak signal.
import type { EvidenceItem } from '@/shared/evidence';
import type { Me } from '@/shared/app';
import type { QueuedUpload } from './offline';
import type { Attachment } from './types';

const MAX_SIDE = 2560;
const QUALITY = 0.85;
const SMALL_BYTES = 1_500_000;

/**
 * A copy of an image no longer than 2560 px on its longest side, as JPEG (quality 0.85). The original comes back
 * unchanged when it isn't an image the browser can draw, is already small, or the copy wouldn't be smaller.
 */
export async function downscaleImage(file: File): Promise<File> {
  if (!file?.type?.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { return file; } // HEIC on most browsers
  try {
    const { width, height } = bitmap;
    const longest = Math.max(width, height);
    if (longest <= MAX_SIDE && file.size <= SMALL_BYTES) return file;
    const scale = Math.min(1, MAX_SIDE / longest);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    let blob: Blob | null;
    if (typeof OffscreenCanvas === 'function') {
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, w, h);
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY });
    } else {
      const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, w, h);
      blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
    }
    if (!blob || blob.size >= file.size) return file;
    const name = `${file.name.replace(/\.[^.]+$/, '')}.jpg`;
    return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified || Date.now() });
  } finally {
    bitmap.close?.();
  }
}

const isImage = (a: { contentType?: string | null; type?: string }): boolean => (a.contentType ?? a.type ?? '').startsWith('image/');
export const isPhoto = (a: Attachment): boolean => a.kind === 'photo' && isImage(a);

/** Stored photos (oldest first, the order they were taken) as grid items. `mine` says whether this login may delete it. */
export function storedPhotos(atts: Attachment[], me: Me): EvidenceItem[] {
  return atts.filter(isPhoto).map((a) => ({
    id: a.id, filename: a.filename, contentType: a.contentType, sizeBytes: a.sizeBytes, kind: a.kind, tags: a.tags ?? [], capturedAt: a.capturedAt, createdAt: a.createdAt,
    mine: a.uploadedBy === me.clientId, queued: false,
  }));
}

/** Photos still on this phone: blob URLs, listed as "Waiting to upload". Call `release()` when they are not shown any more. */
export function queuedPhotos(queued: QueuedUpload[]): { items: EvidenceItem[]; release: () => void } {
  const urls: string[] = [];
  const items = queued.filter((u) => u.kind === 'photo' && (u.type ?? '').startsWith('image/')).map((u): EvidenceItem => {
    const url = URL.createObjectURL(u.blob);
    urls.push(url);
    return { id: u.id, url, filename: u.name, contentType: u.type, sizeBytes: u.blob.size, kind: 'photo', tags: u.tag ? [u.tag] : [], capturedAt: u.capturedAt, mine: true, queued: true };
  });
  return { items, release: () => { for (const u of urls) URL.revokeObjectURL(u); } };
}

/** Other files (as-builts, documents, non-image uploads), opened with a short-lived link. */
export const otherFiles = (atts: Attachment[]): Attachment[] => atts.filter((a) => !isPhoto(a));
