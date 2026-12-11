import { mkdir, writeFile } from 'node:fs/promises';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';

/** Writes the OpenAPI document to openapi/openapi.json (no database connection is opened). */
const config = loadConfig({ ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://unused/unused' });
const db = createPool(config.databaseUrl);
const app = await buildApp({ config, db, logger: false });
await app.ready();
await mkdir('openapi', { recursive: true });
await writeFile('openapi/openapi.json', JSON.stringify(app.swagger(), null, 2) + '\n');
console.log('wrote openapi/openapi.json');
await app.close();
await db.end();
