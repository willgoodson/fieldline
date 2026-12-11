import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { seedFiber } from '../src/seed/fiber.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set');
const db = createPool(url);
await migrate(db, (m) => console.log(m));
await seedFiber(db, (m) => console.log(m), { upgradeWorkflows: process.argv.includes('--upgrade-workflows') });
console.log('seed complete');
await db.end();
