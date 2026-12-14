// The links between the web clients, in the top bar of every page.
export type PageKey = 'board' | 'workorders' | 'admin' | 'ops' | 'people' | 'portal';

export const NAV: { key: PageKey; href: string; label: string }[] = [
  { key: 'board', href: '/board/', label: 'Dispatch' },
  { key: 'workorders', href: '/workorders/', label: 'Work orders' },
  { key: 'admin', href: '/admin/', label: 'Workflows' },
  { key: 'ops', href: '/ops/', label: 'Operations' },
  { key: 'people', href: '/people/', label: 'People' },
  { key: 'portal', href: '/portal/', label: 'Field app' },
];

const HOME_BY_ROLE: Record<string, string> = {
  technician: '/portal/', contractor: '/portal/', dispatcher: '/board/', department_lead: '/board/', admin: '/admin/',
};

/** The page a person lands on after signing in, and where the Fieldline name in the top bar leads. */
export function homeFor(role: string): string {
  return HOME_BY_ROLE[role] ?? '/board/';
}
