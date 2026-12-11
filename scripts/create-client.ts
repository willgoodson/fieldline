import { parseArgs } from 'node:util';
import { createPool } from '../src/db/pool.js';
import { createClient } from '../src/auth/clients.js';
import { SCOPES } from '../src/auth/principal.js';
import { ROLES, type Role } from '../src/workflow/definition.js';

/**
 * Bootstraps API clients from the command line (e.g. the first admin).
 *   npm run client:create -- --name ops-admin --role admin
 *   npm run client:create -- --name bss --role service --scopes jobs:read,jobs:write,jobs:transition,events:read
 */
const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    role: { type: 'string', default: 'admin' },
    scopes: { type: 'string' },
    org: { type: 'string' },
    departments: { type: 'string' },
  },
});
if (!values.name) throw new Error('--name is required');
if (!(ROLES as readonly string[]).includes(values.role!)) throw new Error(`--role must be one of ${ROLES.join(', ')}`);
const role = values.role as Role;
const scopes = values.scopes ? values.scopes.split(',') : role === 'admin' ? [...SCOPES] : ['jobs:read'];

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set');
const db = createPool(url);
const { client, secret } = await createClient(db, {
  name: values.name,
  role,
  scopes,
  orgId: values.org ?? null,
  departments: values.departments ? values.departments.split(',') : [],
});
console.log(JSON.stringify({ client_id: client.id, client_secret: secret, role, scopes }, null, 2));
console.error('Store the secret now: it cannot be shown again.');
await db.end();
