import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fastifyStatic from '@fastify/static';
import { createRequire } from 'node:module';
import path from 'node:path';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import { ApiError } from './lib/errors.js';
import { authPlugin } from './auth/plugin.js';
import { idempotencyPlugin } from './lib/idempotency.js';
import { jobRoutes } from './jobs/routes.js';
import { eventRoutes } from './events/routes.js';
import { webhookRoutes } from './webhooks/routes.js';
import { adminRoutes } from './admin/routes.js';
import { schedulingRoutes } from './scheduling/routes.js';
import { formRoutes } from './forms/routes.js';
import { attachmentRoutes } from './attachments/routes.js';
import { syncRoutes } from './sync/routes.js';
import { projectRoutes } from './projects/routes.js';
import { usageRoutes } from './usage/routes.js';
import { slaRoutes } from './sla/routes.js';
import { integrationRoutes } from './integrations/routes.js';
import { exportRoutes } from './exports/warehouse.js';
import { actionRoutes } from './actions/routes.js';
import { commentRoutes } from './comments/routes.js';
import { reportRoutes } from './reports/routes.js';
import { sessionRoutes } from './auth/sessions.js';
import type { ObjectStore } from './attachments/storage.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    config: Config;
    /** Attachment object storage; null when not configured (attachment endpoints then answer 503). */
    storage: ObjectStore | null;
  }
}

const PG_ERRORS: Record<string, [number, string, string]> = {
  '23503': [422, 'invalid_reference', 'A referenced record does not exist'],
  '23505': [409, 'duplicate', 'A record with this key already exists'],
  '23514': [422, 'constraint_violation', 'A value violates a constraint'],
  '22P02': [400, 'invalid_value', 'A value has an invalid format'],
  '22007': [400, 'invalid_value', 'A date/time value is invalid'],
  '22008': [400, 'invalid_value', 'A date/time value is out of range'],
};

function problem(status: number, code: string, title: string, detail?: string, details?: Record<string, unknown>) {
  return { type: `https://field-jms.dev/problems/${code}`, title, status, code, ...(detail ? { detail } : {}), ...(details ? { details } : {}) };
}

export async function buildApp(opts: { config: Config; db: Db; storage?: ObjectStore | null; logger?: boolean | object }): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? { level: opts.config.logLevel },
    genReqId: (req) => (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].length <= 100 ? req.headers['x-request-id'] : crypto.randomUUID()),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', useDefaults: true, allErrors: true } },
  });
  app.decorate('db', opts.db);
  app.decorate('config', opts.config);
  app.decorate('storage', opts.storage ?? null);

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  app.setErrorHandler((err: FastifyError & { code?: string; detail?: string }, req, reply) => {
    reply.type('application/problem+json');
    if (err instanceof ApiError) return reply.code(err.status).send(problem(err.status, err.code, err.message, undefined, err.details));
    if (err.validation) {
      return reply.code(400).send(problem(400, 'validation_failed', 'Request validation failed', err.message, {
        problems: err.validation.map((v) => ({ path: v.instancePath || err.validationContext || '/', message: v.message })),
      }));
    }
    const pg = err.code ? PG_ERRORS[err.code] : undefined;
    if (pg) return reply.code(pg[0]).send(problem(pg[0], pg[1], pg[2], err.detail));
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send(problem(err.statusCode, err.code ?? 'bad_request', err.message));
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(problem(500, 'internal_error', 'Internal server error'));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).type('application/problem+json').send(problem(404, 'not_found', `No route for ${req.method} ${req.url.split('?')[0]}`));
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Field Job Management System API',
        version: '1.0.0',
        description:
          'Source of truth for field jobs. Authenticate with OAuth2 client credentials (POST /oauth/token). ' +
          'Mutations accept an Idempotency-Key header; PATCH requires If-Match with the ETag from a previous read. ' +
          'Changes are published as CloudEvents via webhooks and the GET /events change feed.',
      },
      components: {
        securitySchemes: {
          oauth2: { type: 'oauth2', flows: { clientCredentials: { tokenUrl: '/oauth/token', scopes: {} } } },
          bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
      security: [{ bearer: [] }],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // Web clients of this same API (dispatch board, workflow admin, operations, setup, field app), plus shared code and the map library.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const leafletDir = path.join(path.dirname(createRequire(import.meta.url).resolve('leaflet/package.json')), 'dist');
  let decorateReply = true;
  // Every folder under web/ is a page (shared/ holds common modules), so a new page needs no change here.
  const uis = readdirSync(path.join(root, 'web'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  // A page folder becomes the /<name>/ URL prefix, so it must not shadow an API path (its asset URLs would hit API routes).
  const API_PREFIXES = new Set(['action-targets', 'assignments', 'attachments', 'clients', 'comments', 'crews', 'departments', 'docs', 'events', 'exports',
    'form-submissions', 'form-templates', 'health', 'integrations', 'jobs', 'job-types', 'me', 'oauth', 'openapi.json', 'orgs', 'ready', 'reports',
    'schedule', 'scopes', 'sessions', 'sync', 'tasks', 'usage', 'usage-codes', 'vendor', 'webhooks', 'workflows']);
  const clash = uis.filter((u) => API_PREFIXES.has(u));
  if (clash.length) throw new Error(`web/${clash.join(', web/')}: page folder names clash with API paths; rename them`);
  for (const ui of uis) {
    await app.register(fastifyStatic, { root: path.join(root, 'web', ui), prefix: `/${ui}/`, decorateReply });
    decorateReply = false;
    if (ui !== 'shared') app.get(`/${ui}`, { schema: { hide: true } }, (_req, reply) => reply.redirect(`/${ui}/`));
  }
  await app.register(fastifyStatic, { root: leafletDir, prefix: '/vendor/leaflet/', decorateReply: false });
  // The front door: /home/ routes each person to their page (or shows the sign-in form).
  app.get('/', { schema: { hide: true } }, (_req, reply) => reply.redirect(uis.includes('home') ? '/home/' : '/board/'));

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/health', { schema: { hide: true } }, async () => ({ status: 'ok' }));
  app.get('/ready', { schema: { hide: true } }, async (_req, reply) => {
    try {
      await opts.db.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  // Applied on the root instance (not registered) so their hooks and decorators reach every route plugin.
  await authPlugin(app);
  await idempotencyPlugin(app);
  await app.register(jobRoutes);
  await app.register(eventRoutes);
  await app.register(webhookRoutes);
  await app.register(adminRoutes);
  await app.register(schedulingRoutes);
  await app.register(formRoutes);
  await app.register(attachmentRoutes);
  await app.register(syncRoutes);
  await app.register(projectRoutes);
  await app.register(usageRoutes);
  await app.register(slaRoutes);
  await app.register(integrationRoutes);
  await app.register(exportRoutes);
  await app.register(actionRoutes);
  await app.register(commentRoutes);
  await app.register(reportRoutes);
  await app.register(sessionRoutes);
  return app;
}
