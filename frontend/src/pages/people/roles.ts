import { humanize } from '@/shared/format';

export interface RoleInfo { label: string; help: string; /** null: every scope */ scopes: string[] | null }

export const ROLES: Record<string, RoleInfo> = {
  technician: { label: 'Field technician', help: 'Uses the field app: sees jobs booked to their crew, moves them along, logs time and materials.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] },
  contractor: { label: 'Field technician (contractor)', help: 'A contractor company\'s person: sees only jobs assigned to their company. Needs a contractor company.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] },
  dispatcher: { label: 'Dispatcher', help: 'Plans and books crews on the dispatch board.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read', 'reports:read'] },
  department_lead: { label: 'Department lead', help: 'Runs their department\'s work and books crews, like a dispatcher, scoped to their departments.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read', 'reports:read'] },
  admin: { label: 'Admin', help: 'Sets up workflows, people and integrations.', scopes: null },
  read_only: { label: 'Read only', help: 'Can look at jobs and reports, change nothing.', scopes: ['jobs:read', 'events:read', 'reports:read'] },
  service: { label: 'Service (integration)', help: 'Another system calling the API, e.g. billing or the 811 bridge.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read'] },
};

export const roleLabel = (r: string): string => ROLES[r]?.label ?? humanize(r);

/** A key from a name: "Splice crew 3" → splice-crew-3 (dash) or splice_crew_3. */
export const keyFrom = (name: string, dash = false): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, dash ? '-' : '_').replace(/^[-_]+|[-_]+$/g, '').replace(/^(\d)/, 'x$1').slice(0, 60);
