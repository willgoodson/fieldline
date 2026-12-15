import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, emitEvent, point, setupTestEnv, type Caller, type TestEnv } from './helpers.js';
import { FakeSmtp, readMessage } from './fake-smtp.js';
import { defaultWorkerOptions, deliverOnce, relayOnce, type WorkerOptions } from './workers.js';

// The fake SMTP server's port must stay inside the project's 57000-57500 range.
const SMTP_PORT = 57105;

describe('email notifications', () => {
  let env: TestEnv;
  let admin: Caller, dispatcher: Caller;
  const smtp = new FakeSmtp(SMTP_PORT);
  let jobId = '';
  const fast: WorkerOptions = { ...defaultWorkerOptions, backoffSeconds: () => 0, requestTimeoutMs: 3000 };
  const pump = async () => {
    while ((await relayOnce(env, 100)) > 0);
    while ((await deliverOnce(env, fast)) > 0);
  };
  const settings = { host: '127.0.0.1', port: SMTP_PORT, tls: 'none', username: 'mailer', password: 's3cret', from: 'fieldline@example.com', fromName: 'Fieldline' };

  beforeAll(async () => {
    env = await setupTestEnv();
    admin = await caller(env, 'admin');
    dispatcher = await caller(env, 'dispatcher', { scopes: ['jobs:read', 'jobs:write', 'webhooks:manage'] });
    await smtp.start();
    jobId = (await admin.req('POST', '/jobs', { jobType: 'drop_install', title: 'Drop at Oak', location: point(), address: { line1: '4 Oak Ave' } })).json().id;
    await pump();
  });
  afterAll(async () => {
    await smtp.stop();
    await env.close();
  });

  it('keeps SMTP settings for admins, with the password encrypted and never returned', async () => {
    expect((await admin.req('GET', '/email/settings')).json()).toMatchObject({ configured: false });
    expect((await dispatcher.req('PUT', '/email/settings', settings)).statusCode).toBe(403);
    expect((await admin.req('PUT', '/email/settings', { ...settings, from: 'nope' })).statusCode).toBe(400);
    const res = await admin.req('PUT', '/email/settings', settings);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ configured: true, host: '127.0.0.1', port: SMTP_PORT, username: 'mailer', passwordSet: true, from: 'fieldline@example.com' });
    expect(res.body).not.toContain('s3cret');
    const { rows } = await env.db.query('SELECT password FROM email_settings');
    expect(rows[0].password).toMatch(/^enc:v1:/);
    // Leaving the password out keeps it.
    expect((await admin.req('PUT', '/email/settings', { ...settings, password: undefined, fromName: 'Dispatch' })).json()).toMatchObject({ passwordSet: true, fromName: 'Dispatch' });
  });

  it('sends a test email', async () => {
    const out = (await admin.req('POST', '/email/test', { to: 'me@example.com' })).json();
    expect(out).toMatchObject({ ok: true });
    const m = smtp.messages.at(-1)!;
    expect(m).toMatchObject({ from: 'fieldline@example.com', to: ['me@example.com'], auth: '\u0000mailer\u0000s3cret' });
    expect(readMessage(m.data).subject).toBe('Fieldline test email');
    const refused = (await admin.req('POST', '/email/test', { to: 'x@refused.example' })).json();
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('refused') });
  });

  it('delivers a mailto: subscription with the template subject and body, and logs it like a webhook', async () => {
    const preset = (await admin.req('GET', '/webhooks/presets')).json().items.find((p: { key: string }) => p.key === 'email');
    expect(preset).toMatchObject({ category: 'email', urlPrefix: 'mailto:' });
    const sub = (await dispatcher.req('POST', '/webhooks', {
      name: 'Updates by email', url: 'mailto:dispatch@example.com,noc@example.com', eventTypes: ['job.updated'],
      transform: 'template.v1', transformConfig: { ...preset.transformConfig, baseUrl: 'https://fl.example' },
    }));
    expect(sub.statusCode).toBe(201);
    const etag = (await admin.req('GET', `/jobs/${jobId}`)).headers.etag as string;
    await admin.req('PATCH', `/jobs/${jobId}`, { title: 'Drop at Oak Ave' }, { 'if-match': etag });
    const before = smtp.messages.length;
    await pump();
    expect(smtp.messages.length).toBe(before + 1);
    const m = smtp.messages.at(-1)!;
    expect(m.to).toEqual(['dispatch@example.com', 'noc@example.com']);
    const msg = readMessage(m.data);
    expect(msg.subject).toMatch(/^\[Fieldline\] \S+ Drop at Oak Ave: Job updated$/);
    expect(msg.text).toContain('Address: 4 Oak Ave');
    expect(msg.text).toContain(`Open the job: https://fl.example/workorders/#job=${jobId}`);
    expect(msg.headers['x-fieldline-event']).toMatch(/^evt_/);
    const { items } = (await dispatcher.req('GET', `/webhooks/${sub.json().id}/deliveries`)).json();
    expect(items[0]).toMatchObject({ status: 'delivered', lastStatusCode: 250 });

    // Preview shows the subject and text without sending.
    const prev = (await dispatcher.req('POST', '/webhooks/preview', { url: 'mailto:a@example.com', eventTypes: ['job.updated'], transform: 'template.v1', transformConfig: preset.transformConfig })).json();
    expect(prev).toMatchObject({ contentType: 'text/plain; charset=utf-8', subject: expect.stringContaining('Drop at Oak Ave') });
    expect(smtp.messages.length).toBe(before + 1);
  });

  it('sends workflow notify steps to an email action target, and test-sends it', async () => {
    const put = await admin.req('PUT', '/action-targets/oncall-mail', { name: 'On-call by email', url: 'mailto:oncall@example.com', transform: null });
    expect(put.statusCode).toBe(201);
    await emitEvent(env.db, { type: 'job.notified', jobId, data: { target: 'oncall-mail', message: 'Crew needs help at the cabinet', urgent: true } });
    const before = smtp.messages.length;
    await pump();
    const m = smtp.messages.slice(before);
    expect(m).toHaveLength(1);
    expect(readMessage(m[0]!.data)).toMatchObject({ subject: '[Fieldline] Crew needs help at the cabinet' });
    expect(readMessage(m[0]!.data).text).toContain('Crew needs help at the cabinet');

    const test = (await admin.req('POST', `/webhooks/${put.json().target.subscriptionId}/test`)).json();
    expect(test).toMatchObject({ ok: true, status: 250, payload: expect.stringContaining('Subject: [Fieldline] Test event') });
    expect(smtp.messages.at(-1)!.to).toEqual(['oncall@example.com']);
  });

  it('refuses bad addresses and built-in transforms for email, and retries when email is not set up', async () => {
    expect((await admin.req('POST', '/webhooks', { name: 'x', url: 'mailto:not-an-address', eventTypes: ['job.*'] })).statusCode).toBe(400);
    expect((await admin.req('POST', '/webhooks', { name: 'x', url: 'mailto:a@example.com', eventTypes: ['job.*'], transform: 'billing.v1' })).json().code).toBe('invalid_transform');
    expect((await admin.req('DELETE', '/email/settings')).statusCode).toBe(204);
    const sub = (await admin.req('POST', '/webhooks', { name: 'y', url: 'mailto:y@example.com', eventTypes: ['job.updated'] })).json();
    const etag = (await admin.req('GET', `/jobs/${jobId}`)).headers.etag as string;
    await admin.req('PATCH', `/jobs/${jobId}`, { title: 'Drop at Oak' }, { 'if-match': etag });
    await relayOnce(env, 100);
    await deliverOnce(env, { ...fast, backoffSeconds: () => 3600 });
    const { items } = (await admin.req('GET', `/webhooks/${sub.id}/deliveries`)).json();
    expect(items[0]).toMatchObject({ status: 'pending', attempts: 1, lastError: expect.stringContaining('email is not set up') });
  });
});
