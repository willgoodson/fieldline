// The links between the web clients, in the top bar of every page.
export type PageKey = 'board' | 'workorders' | 'admin' | 'ops' | 'setup' | 'portal';

export const NAV: { key: PageKey; href: string; label: string }[] = [
  { key: 'board', href: '/board/', label: 'Dispatch' },
  { key: 'workorders', href: '/workorders/', label: 'Work orders' },
  { key: 'admin', href: '/admin/', label: 'Workflows' },
  { key: 'ops', href: '/ops/', label: 'Operations' },
  { key: 'setup', href: '/setup/', label: 'Setup' },
  { key: 'portal', href: '/portal/', label: 'Field app' },
];
