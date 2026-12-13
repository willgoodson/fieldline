import type { Queryable } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { hashSecret, randomSecret, verifySecret } from '../lib/secrets.js';
import { badRequest } from '../lib/errors.js';
import type { Role } from '../workflow/definition.js';
import { SCOPES, type Principal } from './principal.js';
import type { Actor } from '../events/emit.js';
import { ACCESS_CONTROL_ACTOR, isPerson, revokeAllForClient } from './sessions.js';

interface ClientRow {
  id: string;
  name: string;
  secret_hash: string;
  role: Role;
  scopes: string[];
  org_id: string | null;
  departments: string[];
  active: boolean;
  created_at: Date;
}

export function toPrincipal(r: ClientRow): Principal {
  return { clientId: r.id, name: r.name, role: r.role, scopes: r.scopes, orgId: r.org_id, departments: r.departments };
}

export function clientView(r: ClientRow) {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    scopes: r.scopes,
    orgId: r.org_id,
    departments: r.departments,
    active: r.active,
    createdAt: r.created_at.toISOString(),
  };
}

export interface NewClient {
  name: string;
  role: Role;
  scopes: string[];
  orgId?: string | null;
  departments?: string[];
}

function checkScopes(scopes: string[]) {
  const unknown = scopes.filter((s) => !(SCOPES as readonly string[]).includes(s));
  if (unknown.length) throw badRequest('unknown_scope', `unknown scopes: ${unknown.join(', ')}`);
}

/** Creates a client and returns it with its plaintext secret (shown exactly once). */
export async function createClient(q: Queryable, c: NewClient) {
  checkScopes(c.scopes);
  if (c.role === 'contractor' && !c.orgId) throw badRequest('org_required', 'contractor clients must belong to an org');
  const id = newId('cli');
  const secret = randomSecret();
  const { rows } = await q.query<ClientRow>(
    `INSERT INTO api_clients (id, name, secret_hash, role, scopes, org_id, departments)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [id, c.name, await hashSecret(secret), c.role, c.scopes, c.orgId ?? null, c.departments ?? []],
  );
  return { client: clientView(rows[0]!), secret };
}

/**
 * Deactivating a client, or turning a person into a service, ends all of their sign-in sessions (and voids unused
 * sign-in codes). `actor` is recorded on the `session.revoked` event.
 */
export async function updateClient(
  q: Queryable,
  id: string,
  patch: { active?: boolean; scopes?: string[]; role?: Role; departments?: string[]; name?: string; orgId?: string | null },
  actor: Actor = ACCESS_CONTROL_ACTOR,
) {
  if (patch.scopes) checkScopes(patch.scopes);
  const { rows: cur } = await q.query<ClientRow>('SELECT * FROM api_clients WHERE id = $1', [id]);
  if (!cur[0]) return null;
  const role = patch.role ?? cur[0].role;
  const orgId = 'orgId' in patch ? patch.orgId ?? null : cur[0].org_id;
  if (role === 'contractor' && !orgId) throw badRequest('org_required', 'contractor clients must belong to an org');
  const { rows } = await q.query<ClientRow>(
    `UPDATE api_clients SET
       active = COALESCE($2, active), scopes = COALESCE($3, scopes), role = COALESCE($4, role),
       departments = COALESCE($5, departments), name = COALESCE($6, name), org_id = $7
     WHERE id = $1 RETURNING *`,
    [id, patch.active ?? null, patch.scopes ?? null, patch.role ?? null, patch.departments ?? null, patch.name ?? null, orgId],
  );
  if (rows[0] && (!rows[0].active || !isPerson(rows[0].role))) {
    await revokeAllForClient(q, id, rows[0].active ? 'no_longer_a_person' : 'client_deactivated', actor);
  }
  return rows[0] ? clientView(rows[0]) : null;
}

/**
 * Issues a new secret (shown exactly once); the old one stops working immediately, and every sign-in session
 * (refresh token, and access tokens issued from one) ends too. Plain client-credentials tokens expire on their own.
 */
export async function resetSecret(q: Queryable, id: string, actor: Actor = ACCESS_CONTROL_ACTOR) {
  const secret = randomSecret();
  const { rows } = await q.query<ClientRow>('UPDATE api_clients SET secret_hash = $2 WHERE id = $1 RETURNING *', [id, await hashSecret(secret)]);
  if (rows[0]) await revokeAllForClient(q, id, 'secret_reset', actor);
  return rows[0] ? { client: clientView(rows[0]), secret } : null;
}

export async function listClients(q: Queryable) {
  const { rows } = await q.query<ClientRow>('SELECT * FROM api_clients ORDER BY created_at');
  return rows.map(clientView);
}

/**
 * The active client behind a token. With `sessionId` (tokens issued from a sign-in session), the session must still
 * be live too, so signing out a device or everywhere cuts off its access tokens at once.
 */
export async function loadActivePrincipal(q: Queryable, id: string, sessionId: string | null = null): Promise<Principal | null> {
  const { rows } = await q.query<ClientRow>(
    `SELECT * FROM api_clients c WHERE c.id = $1 AND c.active
        AND ($2::text IS NULL OR EXISTS (
          SELECT 1 FROM auth_sessions s WHERE s.family_id = $2 AND s.client_id = c.id
             AND s.revoked_at IS NULL AND s.replaced_by IS NULL AND s.expires_at > now()))`,
    [id, sessionId],
  );
  return rows[0] ? toPrincipal(rows[0]) : null;
}

export async function authenticateClient(q: Queryable, id: string, secret: string): Promise<Principal | null> {
  const { rows } = await q.query<ClientRow>('SELECT * FROM api_clients WHERE id = $1 AND active', [id]);
  const row = rows[0];
  if (!row || !(await verifySecret(secret, row.secret_hash))) return null;
  return toPrincipal(row);
}
