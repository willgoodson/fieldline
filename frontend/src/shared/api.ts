// Typed API client. Paths, parameters, bodies and answers are typed from openapi/openapi.json (`npm run fe:types`
// regenerates api-types.ts), so a wrong path or field is a compile error:
//
//   const { data } = await api.get('/jobs/{id}', { path: { id }, query: { include: 'tasks,holds' } });
//   await api.patch('/jobs/{id}', { path: { id }, body: { title }, headers: ifMatch(job.version) });
//
// Requests carry the bearer token, renew it before it expires and once on a 401, then give up and call the expiry
// handler (see session.ts). Errors are ApiError with the problem+json body.
import type { paths } from './api-types';
import { ApiError, type Problem } from './problem';
import { REFRESH_EARLY_MS, SessionEnded, accessToken, clearSession, handlers, readSession, refreshSession } from './session';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Op<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]>;

/** The paths that have an operation for a method. */
export type PathsWith<M extends Method> = { [P in keyof paths]: [Op<P, M>] extends [never] ? never : P }[keyof paths];

type JsonBody<T> = T extends { content: { 'application/json': infer B } } ? B : never;
type Params<O> = O extends { parameters: infer P } ? P : object;
type PathPart<O> = Params<O> extends { path: infer X } ? { path: X } : unknown;
type QueryPart<O> = Params<O> extends { query?: infer Q } ? { query?: Exclude<Q, undefined> } : unknown;
type BodyPart<O> = O extends { requestBody: { content: { 'application/json': infer B } } } ? { body: B }
  : O extends { requestBody?: { content: { 'application/json': infer B } } } ? { body?: B } : unknown;
type Success<O> = O extends { responses: infer R } ? JsonBody<R[Extract<keyof R, 200 | 201>]> : never;

/** What a call takes besides the path: `path` params, `query`, JSON `body` and extra request `headers`. */
export type Options<O> = PathPart<O> & QueryPart<O> & BodyPart<O> & { headers?: Record<string, string> };
type Args<O> = object extends Options<O> ? [options?: Options<O>] : [options: Options<O>];

/** The JSON answer of an operation (null for 204). */
export type Answer<P extends keyof paths, M extends Method> = [Success<Op<P, M>>] extends [never] ? null : Success<Op<P, M>>;
/** The query parameters of an operation. */
export type Query<P extends keyof paths, M extends Method = 'get'> = QueryPart<Op<P, M>> extends { query?: infer Q } ? Q : never;
/** The JSON body of an operation. */
export type Body<P extends keyof paths, M extends Method> = BodyPart<Op<P, M>> extends { body?: infer B } ? B : never;

export interface Reply<T> { data: T; etag: string | null }

interface RawOptions { path?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> }

function buildUrl(template: string, o: RawOptions): string {
  const path = template.replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(String(o.path?.[k] ?? '')));
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}

function expire(): ApiError {
  handlers.onExpired('Your session expired. Sign in again.');
  clearSession();
  return new ApiError(401, null);
}

async function request(method: Method, template: string, o: RawOptions = {}): Promise<Reply<unknown>> {
  // Renew shortly before expiry. With no signal this fails quietly and the request below reports it.
  const s = readSession();
  if (s?.refresh && s.accessExp - Date.now() < REFRESH_EARLY_MS / 2) {
    try { await refreshSession(); } catch (err) { if (err instanceof SessionEnded) throw expire(); }
  }
  const url = buildUrl(template, o);
  const send = (token: string | null) => fetch(url, {
    method: method.toUpperCase(),
    headers: { authorization: `Bearer ${token}`, ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const used = accessToken();
  let res: Response;
  try { res = await send(used); } catch { throw new ApiError(undefined, null); } // no signal
  if (res.status === 401 && readSession()?.refresh) {
    // Another tab may already hold a newer token; otherwise renew it. Then try once more.
    if (accessToken() === used) {
      try { await refreshSession(); } catch (err) { if (err instanceof SessionEnded) throw expire(); throw err; }
    }
    try { res = await send(accessToken()); } catch { throw new ApiError(undefined, null); }
  }
  if (res.status === 401) throw expire();
  const data = res.status === 204 ? null : ((await res.json().catch(() => null)) as unknown);
  if (!res.ok) throw new ApiError(res.status, data as Problem | null);
  return { data, etag: res.headers.get('etag') };
}

const call = <M extends Method>(method: M) =>
  <P extends PathsWith<M>>(path: P, ...args: Args<Op<P, M>>): Promise<Reply<Answer<P, M>>> =>
    request(method, path, args[0] as RawOptions | undefined) as Promise<Reply<Answer<P, M>>>;

export const api = {
  get: call('get'),
  post: call('post'),
  put: call('put'),
  patch: call('patch'),
  delete: call('delete'),
};

/** `If-Match` for an optimistic-concurrency write, from a resource's `version`. */
export const ifMatch = (version: number): Record<string, string> => ({ 'if-match': `"${version}"` });
