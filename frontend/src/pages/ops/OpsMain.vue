<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMe } from '@/shared/app';
import TabBar, { type TabItem } from '@/shared/components/TabBar.vue';
import EmailTab from './EmailTab.vue';
import IntegrationsTab from './IntegrationsTab.vue';
import SlaTab from './SlaTab.vue';
import StorageTab from './StorageTab.vue';
import TargetsTab from './TargetsTab.vue';
import WebhooksTab from './WebhooksTab.vue';
import { TAB_SCOPE, type OpsTab } from './scopes';

defineProps<{ refresh: number }>();
const me = useMe();
const can = (scope: string) => me.scopes.includes(scope);

const tabs = computed<TabItem[]>(() => [
  { key: 'sla', label: 'SLA' },
  { key: 'integrations', label: 'Inbound integrations' },
  { key: 'outbound', label: 'Outbound webhooks' },
  { key: 'targets', label: 'Action targets' },
  { key: 'email', label: 'Email' },
  { key: 'storage', label: 'File storage' },
].map((t) => ({ ...t, hidden: !can(TAB_SCOPE[t.key as OpsTab]) })));

const first = (): OpsTab => {
  const visible = tabs.value.filter((t) => !t.hidden).map((t) => t.key);
  const wanted = location.hash.slice(1);
  return (visible.includes(wanted) ? wanted : visible[0]) as OpsTab;
};
const tab = ref<OpsTab>(first());
const pick = (key: string) => { tab.value = key as OpsTab; history.replaceState(null, '', `#${key}`); };
</script>

<template>
  <main class="ops page">
    <TabBar :model-value="tab" :tabs="tabs" @update:model-value="pick" />
    <SlaTab v-show="tab === 'sla'" :active="tab === 'sla'" :refresh="refresh" />
    <IntegrationsTab v-show="tab === 'integrations'" :active="tab === 'integrations'" :refresh="refresh" />
    <WebhooksTab v-show="tab === 'outbound'" :active="tab === 'outbound'" :refresh="refresh" :can-config="can('admin:config')" />
    <TargetsTab v-show="tab === 'targets'" :active="tab === 'targets'" :refresh="refresh" :can-test="can('webhooks:manage')" />
    <EmailTab v-show="tab === 'email'" :active="tab === 'email'" :refresh="refresh" />
    <StorageTab v-show="tab === 'storage'" :active="tab === 'storage'" :refresh="refresh" />
  </main>
</template>
