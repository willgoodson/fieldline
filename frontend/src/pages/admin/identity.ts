// A stable key for an object in a v-for list, so a row keeps its own input state when the list is reordered.
const ids = new WeakMap<object, number>();
let next = 0;
export function idOf(o: object): number {
  let id = ids.get(o);
  if (id === undefined) { id = ++next; ids.set(o, id); }
  return id;
}
