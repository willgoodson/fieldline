// The signed-in person, shared with every component under AppShell.
import { inject, type InjectionKey, type Ref } from 'vue';
import type { Answer } from './api';

/** GET /me. */
export type Me = Answer<'/me', 'get'>;

export const ME_KEY: InjectionKey<Ref<Me | null>> = Symbol('me');

/** The signed-in person. AppShell renders its content only once /me has answered, so below it this is never null. */
export function useMe(): Me {
  const me = inject(ME_KEY)?.value;
  if (!me) throw new Error('useMe() needs to run inside <AppShell>');
  return me;
}

/** The roles that only work in the field (no office pages). */
export const FIELD_ROLES = ['technician', 'contractor'];

/** The permissions a sign-in can hold (GET /scopes). */
export type Scope = 'jobs:read' | 'jobs:write' | 'jobs:transition' | 'events:read' | 'webhooks:manage' | 'admin:config' | 'admin:clients' | 'reports:read' | 'integrations:manage';

/** Whether this person holds a permission. Read-only people never write, whatever their scopes say. */
export function hasScope(me: Pick<Me, 'role' | 'scopes'>, scope: Scope): boolean {
  if (me.role === 'read_only' && scope !== 'jobs:read' && scope !== 'events:read' && scope !== 'reports:read') return false;
  return me.scopes.includes(scope);
}

/** `can('jobs:write')` for the signed-in person; call it in a component's setup under <AppShell>. */
export function useCan(): (scope: Scope) => boolean {
  const me = useMe();
  return (scope) => hasScope(me, scope);
}

/** Whether a department lead (or anyone limited to departments) may change work owned by `department`. */
export function ownsDepartment(me: Pick<Me, 'role' | 'departments'>, department: string | null | undefined): boolean {
  if (me.role !== 'department_lead' || !me.departments?.length || !department) return true;
  return me.departments.includes(department);
}
