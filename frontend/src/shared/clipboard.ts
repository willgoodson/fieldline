// Copy text to the clipboard. Resolves true when it worked (it needs a secure context and a user gesture).
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
