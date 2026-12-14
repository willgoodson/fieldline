<script setup lang="ts">
// The signed-in field app: loads my work, keeps it fresh (a minute's poll, and whenever something was sent), and
// replays whatever was queued offline as soon as there is signal. Rendered by AppShell only once /me has answered.
import { onBeforeUnmount, onMounted } from 'vue';
import { api } from '@/shared/api';
import { useMe } from '@/shared/app';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import Dialogs from './Dialogs.vue';
import JobDetail from './JobDetail.vue';
import Notices from './Notices.vue';
import * as offline from './offline';
import { pruneDrafts } from './drafts';
import SidePanel from './SidePanel.vue';
import { POLL_MS, alertsOpen, closeJob, hashJob, loadAlerts, loadLists, openJob, refresh, state } from './store';

const me = useMe();
state.me = me;
const cleanups: (() => void)[] = [];
const on = <K extends keyof WindowEventMap>(target: Window, type: K, fn: (e: WindowEventMap[K]) => void) => {
  target.addEventListener(type, fn);
  cleanups.push(() => target.removeEventListener(type, fn));
};

onMounted(async () => {
  offline.remember('me', me);
  offline.pruneCache();
  pruneDrafts();

  // The phone's status bar follows the app's theme.
  const syncThemeColor = () => { document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim(); };
  syncThemeColor();
  const mo = new MutationObserver(syncThemeColor);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  cleanups.push(() => mo.disconnect());

  // Alerts panel: Escape and a click elsewhere close it.
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') alertsOpen.value = false; };
  const onClick = (e: MouseEvent) => { if (alertsOpen.value && !(e.target as Element).closest('#alerts-panel, #bell')) alertsOpen.value = false; };
  document.addEventListener('keydown', onKey);
  document.addEventListener('click', onClick);
  cleanups.push(() => { document.removeEventListener('keydown', onKey); document.removeEventListener('click', onClick); });

  const timer = setInterval(() => void refresh({ quiet: true }), POLL_MS);
  cleanups.push(() => clearInterval(timer));
  const onVisible = () => { if (!document.hidden && Date.now() - state.updatedAt > POLL_MS) void refresh({ quiet: true }); };
  document.addEventListener('visibilitychange', onVisible);
  cleanups.push(() => document.removeEventListener('visibilitychange', onVisible));

  on(window, 'hashchange', () => {
    const id = hashJob();
    if (id && id !== state.selectedJobId) void openJob(id);
    else if (!id && state.selectedJobId) closeJob();
  });

  // Something was sent or refused: show the server's view again.
  cleanups.push(offline.onChange((st) => {
    if (st.lastSync !== state.lastSync) {
      state.lastSync = st.lastSync;
      void refresh({ quiet: true });
    }
  }));

  // A silent sign-in renewal (or a sign-in in another tab) is a good moment to send anything queued.
  on(window, 'fieldline:session' as keyof WindowEventMap, ((e: CustomEvent<{ signedIn?: boolean }>) => { if (e.detail?.signedIn) offline.flush().catch(() => null); }) as never);

  await offline.flush().catch(() => null);
  const [codes, orgs] = await Promise.all([
    offline.cachedGet('codes', () => api.get('/usage-codes', { query: { active: true } })).catch(() => ({ data: { items: [] as typeof state.codes } })),
    me.role === 'contractor' ? offline.cachedGet('orgs', () => api.get('/orgs')).catch(() => ({ data: { items: [] } })) : Promise.resolve({ data: { items: [] } }),
  ]);
  state.codes = codes.data.items;
  await loadLists().catch((err) => toast(describeError(err), 'err'));
  if (me.role === 'contractor') state.crewNote = (orgs.data.items as { id: string; name: string }[]).find((o) => o.id === me.orgId)?.name ?? me.name;
  else state.crewNote = state.myCrews.map((c) => c.name).join(', ');
  await loadAlerts();
  const linked = hashJob();
  if (linked) void openJob(linked);
});

onBeforeUnmount(() => { for (const fn of cleanups) fn(); });
</script>

<template>
  <div class="portal-wrap">
    <div class="top"><Notices /></div>
    <main class="portal" :class="{ 'has-job': state.selectedJobId }">
      <SidePanel />
      <JobDetail />
    </main>
    <Dialogs />
  </div>
</template>
