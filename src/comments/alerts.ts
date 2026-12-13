import type { Queryable } from '../db/pool.js';
import { newId } from '../lib/ids.js';

/** Who to alert about a job. The same audience terms as the workflow `notify` action. */
export interface Audience {
  /** People in crews with a live (not cancelled or completed) booking on the job. */
  assignedCrew?: boolean;
  departments?: string[];
  roles?: string[];
}

/**
 * Resolves an audience to active people. Contractors are only ever alerted about
 * jobs assigned to their own org. `exclude` drops people (the author of a note).
 */
export async function resolveAudience(q: Queryable, job: { id: string; assigned_org_id: string | null }, to: Audience, exclude: string[] = []): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `SELECT DISTINCT c.id FROM api_clients c
     WHERE c.active AND (c.role <> 'contractor' OR c.org_id = $5) AND NOT (c.id = ANY($6::text[]))
       AND (
         ($2 AND c.id IN (SELECT m.client_id FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id
                          WHERE a.job_id = $1 AND a.status NOT IN ('cancelled', 'completed')))
         OR (c.departments && $3::text[])
         OR (c.role = ANY($4::text[]))
       )
     ORDER BY c.id`,
    [job.id, to.assignedCrew === true, to.departments ?? [], to.roles ?? [], job.assigned_org_id, exclude],
  );
  return rows.map((r) => r.id);
}

/** Puts one alert per person in their inbox (GET /me/notifications). The text is fixed now, so it reads the same later. */
export async function writeNotifications(q: Queryable, recipients: string[], jobId: string | null, message: string, urgent = false): Promise<void> {
  if (!recipients.length) return;
  await q.query(
    `INSERT INTO notifications (id, recipient, job_id, message, urgent)
     SELECT r.id, r.recipient, $2, $3, $4 FROM unnest($1::text[], $5::text[]) AS r(recipient, id)`,
    [recipients, jobId, message, urgent, recipients.map(() => newId('ntf'))],
  );
}
