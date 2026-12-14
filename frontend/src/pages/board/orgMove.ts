// A job is with one company and the crew belongs to another: ask before moving the job over.
import { api } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import type { CrewRow } from './util';

let orgs: { id: string; name: string }[] | null = null;

export async function confirmOrgMove(job: { number: string }, crewId: string, crews: CrewRow[]): Promise<boolean> {
  const crew = crews.find((c) => c.id === crewId);
  orgs ??= await api.get('/orgs').then((r) => r.data.items).catch(() => []);
  const org = orgs.find((o) => o.id === crew?.orgId)?.name ?? "the crew's company";
  return confirmDialog({
    title: 'Move to another company?',
    message: `${job.number} is with another company. Move it to ${org}? They'll see it and can work it; the other company no longer will.`,
    okLabel: 'Move job',
  });
}
