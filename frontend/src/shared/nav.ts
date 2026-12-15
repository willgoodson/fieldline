// The links between the web clients, in the top bar of every page, and who may use each page. The top bar shows only
// the pages a person can use, and a page someone opens anyway explains it is not for their role (AppShell).
import { hasScope, type Me } from './app';

export type PageKey = 'board' | 'workorders' | 'admin' | 'ops' | 'people' | 'portal';

type Who = Pick<Me, 'role' | 'scopes'>;
const OFFICE = ['admin', 'dispatcher', 'department_lead', 'read_only'];

export interface Page {
  key: PageKey;
  href: string;
  label: string;
  /** Whether this person can use the page. The API has the last word; this keeps people off pages that would refuse them. */
  canUse: (me: Who) => boolean;
  /** Why someone who can't use it is turned away: one plain sentence, no permission names. */
  notFor: string;
}

export const NAV: Page[] = [
  { key: 'board', href: '/board/', label: 'Dispatch', canUse: (me) => OFFICE.includes(me.role),
    notFor: 'The dispatch board is for dispatchers, department leads and admins. Your jobs are in the Field app.' },
  { key: 'workorders', href: '/workorders/', label: 'Work orders', canUse: (me) => OFFICE.includes(me.role),
    notFor: 'Work orders are for the office: dispatchers, department leads and admins. Your jobs are in the Field app.' },
  { key: 'admin', href: '/admin/', label: 'Workflows', canUse: (me) => hasScope(me, 'admin:config'),
    notFor: 'Workflows, forms and T&M codes are set up by admins.' },
  { key: 'ops', href: '/ops/', label: 'Operations', canUse: (me) => me.role !== 'contractor'
      && (['reports:read', 'integrations:manage', 'webhooks:manage', 'admin:config'] as const).some((s) => hasScope(me, s)),
    notFor: 'Operations (SLA reports, integrations and webhooks) is for the office and admins.' },
  { key: 'people', href: '/people/', label: 'People', canUse: (me) => hasScope(me, 'admin:config'),
    notFor: 'People, crews and departments are set up by admins. Ask an admin if something here needs changing.' },
  { key: 'portal', href: '/portal/', label: 'Field app', canUse: (me) => hasScope(me, 'jobs:read'),
    notFor: 'Your sign-in can\'t see jobs, so the Field app has nothing to show. Ask your admin.' },
];

export const pageOf = (key: PageKey): Page => NAV.find((p) => p.key === key)!;

/** AppShell's `allow` for a page: null lets the person in, otherwise the sentence that explains why not. */
export const allowPage = (key: PageKey) => (me: Who): string | null => {
  const p = pageOf(key);
  return p.canUse(me) ? null : p.notFor;
};

const HOME_BY_ROLE: Record<string, PageKey> = {
  technician: 'portal', contractor: 'portal', dispatcher: 'board', department_lead: 'board', admin: 'admin', read_only: 'board',
};

/** The page a person lands on after signing in, and where the Fieldline name in the top bar leads. */
export function homeFor(role: string): string {
  return pageOf(HOME_BY_ROLE[role] ?? 'board').href;
}

/** The name of a person's home page, for "Go to …" links. */
export const homeLabel = (role: string): string => pageOf(HOME_BY_ROLE[role] ?? 'board').label;
