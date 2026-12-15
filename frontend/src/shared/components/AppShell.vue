<script setup lang="ts">
// The frame every signed-in page lives in: shows the sign-in card only while nobody is signed in, then the top bar and the
// page (default slot, which only renders once /me has answered, so `useMe()` is safe in it). A signed-in person whose role
// can't use the page stays signed in and gets a short "not for your role" view with a link to their own home page.
// It follows sign-in and sign-out in other tabs, has the "Skip to main content" link, and mounts the shared toast,
// confirm and field-form hosts.
import { onBeforeUnmount, onMounted, provide, ref } from 'vue';
import { api } from '../api';
import { ME_KEY, type Me } from '../app';
import { homeFor, homeLabel, type PageKey } from '../nav';
import { accessToken, clearSession, handlers, loginWithPassword, logout, onSessionChange } from '../session';
import ConfirmHost from './ConfirmHost.vue';
import FieldsHost from './FieldsHost.vue';
import LoginCard from './LoginCard.vue';
import ToastHost from './ToastHost.vue';
import TopBar from './TopBar.vue';

const props = defineProps<{
  title: string;
  current?: PageKey;
  /** One line under the sign-in card's title. */
  loginIntro?: string;
  /** Returns a message to refuse this person's role, or null to let them in. */
  allow?: (me: Me) => string | null;
  /** The last known /me, so a page can open with no network (the field app does). */
  offlineMe?: () => Me | null;
  appClass?: string;
}>();

type Phase = 'starting' | 'login' | 'app' | 'refused';
const phase = ref<Phase>('starting');
const message = ref('');
const me = ref<Me | null>(null);
let booted = false;

provide(ME_KEY, me);

function show(next: Phase, msg = '') {
  phase.value = next;
  message.value = msg;
}

function signOut(msg: string) {
  clearSession();
  show('login', msg);
}

async function boot() {
  let found: Me | null;
  try {
    found = (await api.get('/me')).data;
  } catch (err) {
    if ((err as { status?: number }).status === 401) return; // onExpired already showed the sign-in form
    found = accessToken() && (err as { status?: number }).status === undefined ? (props.offlineMe?.() ?? null) : null;
    if (!found) return show('login', 'Could not reach the server.');
  }
  me.value = found;
  booted = true;
  // A role that can't use this page is not a sign-in problem: keep the session and say where to go instead.
  const refusal = props.allow?.(found) ?? null;
  show(refusal ? 'refused' : 'app', refusal ?? '');
}

async function submit(loginName: string, password: string) {
  message.value = '';
  try {
    // The sign-in is shared across tabs, like the plain pages without a "keep me signed in" box.
    await loginWithPassword(loginName, password, { remember: true });
    await boot();
  } catch (err) {
    message.value = err instanceof Error ? err.message : String(err);
  }
}

function leave() {
  show('login');
  void logout();
}

let stop: (() => void) | undefined;
onMounted(() => {
  // A token that has already expired is not "your session expired" news on first load.
  handlers.onExpired = (msg) => signOut(document.readyState === 'complete' && phase.value !== 'login' && phase.value !== 'starting' ? msg : '');
  // Signed in or out in another tab: follow along. (After a sign-in elsewhere a page that already ran needs a reload.)
  stop = onSessionChange((s, { remote }) => {
    if (!remote) return;
    if (!s && (phase.value === 'app' || phase.value === 'refused')) show('login', 'You were signed out in another tab.');
    else if (s && phase.value === 'login') { if (booted) location.reload(); else void boot(); }
  });
  if (accessToken()) void boot(); else show('login');
});
onBeforeUnmount(() => { stop?.(); handlers.onExpired = () => {}; });

/** Skip link: focus the page's main region (its <main>, or whatever follows the top bar). */
function skipToMain(e: Event) {
  const shell = (e.currentTarget as HTMLElement).parentElement;
  const target = shell?.querySelector<HTMLElement>('main, [role="main"]') ?? shell?.querySelector<HTMLElement>('.topbar + *') ?? null;
  if (!target) return;
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  target.focus();
  target.scrollIntoView({ block: 'start' });
}
</script>

<template>
  <LoginCard v-if="phase === 'login'" :title="title" :intro="loginIntro" :error="message" @submit="submit" />
  <div v-else-if="phase === 'app' && me" class="app" :class="appClass">
    <a class="skip-link" href="#main" @click.prevent="skipToMain">Skip to main content</a>
    <TopBar :title="title" :current="current" @logout="leave">
      <template #actions><slot name="actions" /></template>
    </TopBar>
    <slot :me="me" />
  </div>
  <div v-else-if="phase === 'refused' && me" class="app">
    <a class="skip-link" href="#main" @click.prevent="skipToMain">Skip to main content</a>
    <TopBar :title="title" :current="current" @logout="leave" />
    <main id="main" class="page refused">
      <h2>Not available for your role</h2>
      <p>{{ message }}</p>
      <p><a :href="homeFor(me.role)">Go to {{ homeLabel(me.role) }}</a></p>
    </main>
  </div>
  <ToastHost />
  <ConfirmHost />
  <FieldsHost />
</template>

<style>
/* Hidden until it has keyboard focus, then a small accent box in the top-left corner. */
.skip-link {
  position: absolute; left: var(--space-2); top: var(--space-2); z-index: 3000; transform: translateY(-200%);
  padding: var(--space-2) var(--space-3); background: var(--panel-raised); color: var(--accent); border-radius: var(--radius-sm);
  box-shadow: var(--shadow-2); font-weight: 600;
}
.skip-link:focus { transform: none; outline: 2px solid var(--accent); outline-offset: 1px; }
main[tabindex="-1"]:focus { outline: none; }
.page.refused { display: grid; gap: var(--space-2); align-content: start; padding-top: var(--space-6); }
.page.refused h2 { margin: 0; }
.page.refused p { margin: 0; color: var(--ink-2); max-width: 60ch; }
</style>
