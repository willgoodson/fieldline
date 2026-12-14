// Formatting helpers shared by every page.

export const fmtDateTime = (iso: string | null | undefined): string =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—';

export const humanize = (s: unknown): string => String(s ?? '').replaceAll('_', ' ');

export const cap = (t: unknown): string => String(t ?? '').replace(/^./, (c) => c.toUpperCase());

const ADDRESS_ORDER = ['line1', 'line2', 'street', 'unit', 'city', 'state', 'postcode', 'zip', 'country'];

/**
 * A job address object as one line, in postal order (the database keeps its keys sorted, so plain Object.values reads
 * "Austin, TX, 12 Oak St"). Known keys first in postal order, then any others.
 */
export function addressText(a: Record<string, unknown> | null | undefined): string {
  if (!a || typeof a !== 'object') return '';
  const keys = [...ADDRESS_ORDER.filter((k) => k in a), ...Object.keys(a).filter((k) => !ADDRESS_ORDER.includes(k))];
  return keys.map((k) => a[k]).filter((v) => typeof v === 'string' || typeof v === 'number').map(String).filter((v) => v.trim()).join(', ');
}

/** A booking window: "Tue, Dec 15 8:00 AM–10:00 AM". */
export function fmtWindow(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  const day = s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const t = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${day} ${t(s)}–${t(e)}`;
}

/** "5 min ago", "3 d ago", or the date once it is older than two weeks. */
export function relTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
  if (mins < 14 * 1440) return `${Math.round(mins / 1440)} d ago`;
  return new Date(iso).toLocaleDateString([], { dateStyle: 'medium' });
}

/** A file size as people read it: "812 KB", "3.4 MB". */
export const fmtBytes = (n: number | null | undefined): string => {
  if (n === null || n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
};

const TYPE_NAMES: Record<string, string> = {
  'application/pdf': 'PDF', 'text/csv': 'CSV', 'text/plain': 'Text', 'application/zip': 'ZIP',
  'application/msword': 'Word', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.ms-excel': 'Excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint',
  'application/vnd.google-earth.kml+xml': 'KML', 'application/vnd.google-earth.kmz': 'KMZ',
  'image/vnd.dxf': 'DXF', 'application/dxf': 'DXF', 'image/vnd.dwg': 'DWG', 'application/acad': 'DWG',
};

/** A content type as people read it: "PDF", "Excel", "JPEG image". */
export const typeLabel = (type: string | null | undefined): string => {
  if (!type) return '';
  return TYPE_NAMES[type] ?? (type.startsWith('image/') ? `${type.slice(6).toUpperCase()} image` : type);
};
