// Starts a page: loads the shared styles and mounts the root component on #root.
// Every page's main.ts is `mountPage(Page)` plus its own stylesheet import.
//
// First run: while the system has no admin yet, every page except the welcome page sends the browser to /welcome/
// (GET /setup/status is public). If the status cannot be read the page opens as usual and shows its own errors.
import { createApp, type Component } from 'vue';
import './styles/base.css';
import './styles/shared.css';
import './styles/evidence.css';
import './styles/comments.css';

export const WELCOME_PATH = '/welcome/';

interface SetupStatus { needsSetup: boolean; minPasswordLength: number }

/** Whether the system still needs first-run setup; null when the server cannot be asked. */
export async function fetchSetupStatus(): Promise<SetupStatus | null> {
  try {
    const res = await fetch('/setup/status', { headers: { accept: 'application/json' }, cache: 'no-store' });
    return res.ok ? ((await res.json()) as SetupStatus) : null;
  } catch { return null; }
}

export async function mountPage(root: Component): Promise<void> {
  if (!location.pathname.startsWith(WELCOME_PATH) && (await fetchSetupStatus())?.needsSetup) {
    location.replace(WELCOME_PATH);
    return;
  }
  createApp(root).mount('#root');
}
