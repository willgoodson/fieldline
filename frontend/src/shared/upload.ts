// Upload a file to a job from a page that is online (the office pages). The field app has its own queue (portal/offline.ts)
// for phones with no signal. Three steps: ask the API where to upload, PUT the bytes there, confirm. The answer's
// `upload.url` is either a presigned URL on S3-compatible storage or this server's own signed URL (local disk, FTP);
// the client does the same for both.
import { api, type Body } from './api';
import { ApiError, type Problem } from './problem';

/** Photos and documents the server accepts (the file picker's filter). */
export const UPLOAD_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/tiff,image/heic,image/heif,application/pdf,'
  + '.doc,.docx,.xls,.xlsx,.pptx,text/csv,text/plain,.kml,.kmz,.dxf,.dwg,.zip';

const BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff',
  heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf', doc: 'application/msword', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv', txt: 'text/plain', kml: 'application/vnd.google-earth.kml+xml', kmz: 'application/vnd.google-earth.kmz',
  dxf: 'image/vnd.dxf', dwg: 'image/vnd.dwg', zip: 'application/zip',
};

/**
 * The file with the content type its name implies. Browsers leave HEIC, KML and CAD files untyped, and Windows calls a
 * CSV an Excel file. The server still checks the bytes against whatever type is declared.
 */
export function withType(file: File): File {
  const type = BY_EXT[/\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? ''];
  return type && type !== file.type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file;
}

/** PUT the bytes to the URL the API gave. A refusal from this server (wrong content, too big) comes back with its reason. */
export async function sendBytes(upload: { url: string; headers: unknown }, file: Blob): Promise<void> {
  const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers as Record<string, string>, body: file });
  if (put.ok) return;
  const body = (await put.json().catch(() => null)) as Problem | null;
  throw new ApiError(put.status, body?.code ? body : null, body?.title ?? `storage refused the upload (${put.status})`);
}

export async function uploadAttachment(jobId: string, original: File, kind: 'photo' | 'document' | 'as_built' | 'redline' | 'other', tag = '') {
  const file = withType(original);
  const body = {
    kind, filename: file.name, contentType: file.type || 'application/octet-stream', sizeBytes: file.size, tags: tag ? [tag] : [],
    capturedAt: new Date(file.lastModified || Date.now()).toISOString(),
  };
  const { data } = await api.post('/jobs/{id}/attachments', {
    path: { id: jobId }, body: body as unknown as Body<'/jobs/{id}/attachments', 'post'>, headers: { 'idempotency-key': crypto.randomUUID() },
  });
  await sendBytes(data.upload, file);
  await api.post('/attachments/{id}/complete', { path: { id: data.attachment.id } });
  return data.attachment;
}
