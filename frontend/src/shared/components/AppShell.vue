<script setup lang="ts">
// The frame every signed-in page lives in: shows the sign-in card until a token works, then the top bar and the page
// (default slot, which only renders once /me has answered, so `useMe()` is safe in it). It follows sign-in and sign-out in
// other tabs and mounts the shared toast, confirm and field-form hosts.
import { onBeforeUnmount, onMounted, provide, ref } from 'vue';
import { api } from '../api';
import { ME_KEY, type Me } from '../app';
import type { PageKey } from '../nav';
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

type Phase = 'starting' | 'login' | 'app';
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
  const refusal = props.allow?.(found) ?? null;
  if (refusal) return signOut(refusal);
  me.value = found;
  booted = true;
  show('app');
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
  handlers.onExpired = (msg) => signOut(document.readyState === 'complete' && phase.value === 'app' ? msg : '');
  // Signed in or out in another tab: follow along. (After a sign-in elsewhere a page that already ran needs a reload.)
  stop = onSessionChange((s, { remote }) => {
    if (!remote) return;
    if (!s && phase.value === 'app') show('login', 'You were signed out in another tab.');
    else if (s && phase.value === 'login') { if (booted) location.reload(); else void boot(); }
  });
  if (accessToken()) void boot(); else show('login');
});
onBeforeUnmount(() => { stop?.(); handlers.onExpired = () => {}; });
</script>

<template>
  <LoginCard v-if="phase === 'login'" :title="title" :intro="loginIntro" :error="message" @submit="submit" />
  <div v-else-if="phase === 'app' && me" class="app" :class="appClass">
    <TopBar :title="title" :current="current" @logout="leave">
      <template #actions><slot name="actions" /></template>
    </TopBar>
    <slot :me="me" />
  </div>
  <ToastHost />
  <ConfirmHost />
  <FieldsHost />
</template>
