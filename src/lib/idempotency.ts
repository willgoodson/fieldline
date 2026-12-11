import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sha256Hex } from './secrets.js';
import { ApiError, conflict, unprocessable } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    idempotencyKey?: string;
  }
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const STALE_SECONDS = 60;
const REPLAYED_HEADERS = ['etag', 'location', 'content-type'];

/**
 * `Idempotency-Key` support for every mutating request made by an authenticated
 * client. The first request with a key runs normally and its response is stored;
 * a retry with the same key and the same body gets the stored response back
 * (with `Idempotent-Replayed: true`); the same key with a different body is
 * rejected. 5xx responses are not stored so the client can retry.
 */
export async function idempotencyPlugin(app: FastifyInstance) {
  app.addHook('preHandler', async (req: FastifyRequest, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !MUTATING.has(req.method) || !req.principal) return;
    if (key.length < 1 || key.length > 200) throw new ApiError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-200 characters');
    const path = req.url;
    const hash = sha256Hex(`${req.method} ${path}\n${JSON.stringify(req.body ?? null)}`);
    const clientId = req.principal.clientId;

    const inserted = await app.db.query(
      `INSERT INTO idempotency_keys (client_id, key, method, path, request_hash, state)
       VALUES ($1, $2, $3, $4, $5, 'in_progress')
       ON CONFLICT (client_id, key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, method = EXCLUDED.method, path = EXCLUDED.path, created_at = now()
         WHERE idempotency_keys.state = 'in_progress'
           AND idempotency_keys.created_at < now() - make_interval(secs => $6)
       RETURNING client_id`,
      [clientId, key, req.method, path, hash, STALE_SECONDS],
    );
    if (inserted.rowCount === 1) {
      req.idempotencyKey = key;
      return;
    }
    const { rows } = await app.db.query(
      'SELECT request_hash, state, response_status, response_body, response_headers FROM idempotency_keys WHERE client_id = $1 AND key = $2',
      [clientId, key],
    );
    const existing = rows[0];
    if (!existing) throw conflict('idempotency_race', 'Idempotency key state changed; retry');
    if (existing.request_hash !== hash) {
      throw unprocessable('idempotency_key_reused', 'Idempotency-Key was already used for a different request');
    }
    if (existing.state === 'in_progress') throw conflict('request_in_progress', 'A request with this Idempotency-Key is still in progress');
    reply.headers({ ...(existing.response_headers ?? {}), 'idempotent-replayed': 'true' });
    return reply.code(existing.response_status).send(existing.response_body);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.idempotencyKey || !req.principal) return payload;
    const clientId = req.principal.clientId;
    if (reply.statusCode >= 500) {
      await app.db.query('DELETE FROM idempotency_keys WHERE client_id = $1 AND key = $2', [clientId, req.idempotencyKey]);
      return payload;
    }
    let body: unknown = null;
    if (typeof payload === 'string' && payload.length) {
      try {
        body = JSON.parse(payload);
      } catch {
        body = payload;
      }
    }
    const headers: Record<string, string> = {};
    for (const h of REPLAYED_HEADERS) {
      const v = reply.getHeader(h);
      if (typeof v === 'string') headers[h] = v;
    }
    await app.db.query(
      `UPDATE idempotency_keys SET state = 'completed', response_status = $3, response_body = $4, response_headers = $5
       WHERE client_id = $1 AND key = $2`,
      [clientId, req.idempotencyKey, reply.statusCode, JSON.stringify(body), headers],
    );
    return payload;
  });
}
