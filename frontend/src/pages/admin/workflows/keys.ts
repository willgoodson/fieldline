/** A workflow key from a name: "Pole inspection" → pole_inspection. */
export const keyFrom = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'w_$1').slice(0, 60);
