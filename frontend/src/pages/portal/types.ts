// The shapes the field app works with, from the API contract.
import type { Answer } from '@/shared/api';

export type Job = Answer<'/jobs/{id}', 'get'>;
/** A job fetched with ?include=transitions,holds,tasks. */
export type FullJob = Job & { tasks: NonNullable<Job['tasks']>; holds: NonNullable<Job['holds']>; transitions: NonNullable<Job['transitions']> };
export type Transition = NonNullable<Job['transitions']>[number];
export type Task = NonNullable<Job['tasks']>[number] & { queued?: boolean };
export type Work = Answer<'/me/work', 'get'>;
export type Booking = Work['bookings'][number] & { queued?: boolean };
export type WorkJob = Work['openJobs'][number];
export type Assignment = Answer<'/jobs/{id}/assignments', 'get'>['items'][number] & { queued?: boolean };
export type UsageEntry = Answer<'/jobs/{id}/usage', 'get'>['items'][number];
export type FormSubmission = Answer<'/jobs/{id}/forms', 'get'>['items'][number];
export type Template = Answer<'/form-templates', 'get'>['items'][number];
export type Attachment = Answer<'/jobs/{id}/attachments', 'get'>['items'][number];
export type JobEvent = Answer<'/jobs/{id}/history', 'get'>['events'][number];
export type Dependencies = Answer<'/jobs/{id}/dependencies', 'get'>;
export type UsageCode = Answer<'/usage-codes', 'get'>['items'][number];
export type Alert = Answer<'/me/notifications', 'get'>['items'][number];
export type Alerts = Answer<'/me/notifications', 'get'>;
export type Crew = Answer<'/crews', 'get'>['items'][number];
