import type { Role } from '../workflow/definition.js';

export const SCOPES = [
  'jobs:read',
  'jobs:write',
  'jobs:transition',
  'events:read',
  'webhooks:manage',
  'admin:config',
  'admin:clients',
  'reports:read',
  'integrations:manage',
] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * The authenticated caller: a service or a person (until OIDC for people lands). People may sign in with a one-time
 * code and keep a refresh-token session per device (see sessions.ts); services use client credentials only.
 */
export interface Principal {
  clientId: string;
  name: string;
  role: Role;
  scopes: string[];
  orgId: string | null;
  departments: string[];
}

export function actorOf(p: Principal) {
  return { clientId: p.clientId, name: p.name, role: p.role };
}

/** Contractors only ever see jobs assigned to their own org. */
export function orgScope(p: Principal): string | null {
  return p.role === 'contractor' ? p.orgId : null;
}
