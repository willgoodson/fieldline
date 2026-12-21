export type OpsTab = 'sla' | 'integrations' | 'outbound' | 'targets' | 'storage' | 'email';

/** The permission each tab needs. */
export const TAB_SCOPE: Record<OpsTab, string> = { sla: 'reports:read', integrations: 'integrations:manage', outbound: 'webhooks:manage', targets: 'admin:config', storage: 'admin:config', email: 'admin:config' };
