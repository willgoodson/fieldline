import { badRequest } from '../lib/errors.js';

export interface Geometry {
  type: string;
  coordinates: unknown;
}

const isPosition = (p: unknown): boolean =>
  Array.isArray(p) &&
  (p.length === 2 || p.length === 3) &&
  p.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
  Math.abs(p[0] as number) <= 180 &&
  Math.abs(p[1] as number) <= 90;

const isLine = (l: unknown) => Array.isArray(l) && l.length >= 2 && l.every(isPosition);

const isRing = (r: unknown) => {
  if (!Array.isArray(r) || r.length < 4 || !r.every(isPosition)) return false;
  const first = r[0] as number[];
  const last = r[r.length - 1] as number[];
  return first[0] === last[0] && first[1] === last[1];
};

const isPolygon = (p: unknown) => Array.isArray(p) && p.length >= 1 && p.every(isRing);

const CHECKS: Record<string, (c: unknown) => boolean> = {
  Point: isPosition,
  LineString: isLine,
  Polygon: isPolygon,
  MultiPoint: (c) => Array.isArray(c) && c.length > 0 && c.every(isPosition),
  MultiLineString: (c) => Array.isArray(c) && c.length > 0 && c.every(isLine),
  MultiPolygon: (c) => Array.isArray(c) && c.length > 0 && c.every(isPolygon),
};

/** Validates a WGS84 GeoJSON geometry (lon, lat order) before it reaches PostGIS. */
export function assertGeometry(g: unknown): asserts g is Geometry {
  const geom = g as Geometry;
  const check = geom && typeof geom === 'object' ? CHECKS[geom.type] : undefined;
  if (!check) throw badRequest('invalid_location', `location.type must be one of ${Object.keys(CHECKS).join(', ')}`);
  if (!check(geom.coordinates)) {
    throw badRequest('invalid_location', `location.coordinates are not a valid ${geom.type} in WGS84 [lon, lat]`);
  }
}
