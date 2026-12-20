// Inline errors for short dialog forms (Book crew, Move booking). The submit button stays enabled; on submit our own
// checks run, each message shows under its field, and focus goes to the first field that has one. Forms use
// `novalidate`, so the browser's bubbles never show. The same idea as pages/ops/formErrors.ts, kept here small so the
// board does not depend on the Operations page.
import { reactive } from 'vue';

export type Errors = Record<string, string>;

/** Errors for one form, with focus moved to the first field that has one. */
export function useErrors() {
  const errors = reactive<Errors>({});
  function set(next: Errors) {
    for (const k of Object.keys(errors)) delete errors[k];
    Object.assign(errors, Object.fromEntries(Object.entries(next).filter(([, v]) => v)));
  }
  /** Focuses the first field (in page order) with an error; true when there was one. */
  function focusFirst(form: HTMLElement | null | undefined): boolean {
    const names = Object.keys(errors);
    if (!form || !names.length) return false;
    const el = [...form.querySelectorAll<HTMLElement>('[name]')].find((e) => names.includes(e.getAttribute('name') ?? ''));
    el?.focus();
    return !!el;
  }
  return { errors, set, focusFirst };
}

/** aria wiring for a field: its name, the invalid state and the id of its error. */
export function fieldAttrs(errors: Errors, uid: string, name: string) {
  const invalid = !!errors[name];
  return { name, 'aria-invalid': invalid ? 'true' : undefined, 'aria-describedby': invalid ? `${uid}-${name}-err` : undefined } as const;
}
