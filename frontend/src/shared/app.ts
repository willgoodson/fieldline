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
