// Runs an API call and turns a failure into an error toast. Resolves { value } on success, null on failure, so a caller
// can tell "done" from "refused":  `const r = await attempt(() => api.post(...), 'Saved'); if (r) ...`
import { describeError } from './problem';
import { toast } from './toast';

export async function attempt<T>(fn: () => Promise<T>, okMessage?: string): Promise<{ value: T } | null> {
  try {
    const value = await fn();
    if (okMessage) toast(okMessage);
    return { value };
  } catch (err) {
    toast(describeError(err), 'err');
    return null;
  }
}
