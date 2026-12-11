import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { buildApp } from './app.js';
import { startWorkers } from './webhooks/workers.js';
import { createObjectStore, storageConfigFromEnv } from './attachments/storage.js';

const config = loadConfig();
const db = createPool(config.databaseUrl);
const storageConfig = storageConfigFromEnv(process.env);
const storage = storageConfig ? createObjectStore(storageConfig) : null;
const app = await buildApp({ config, db, storage });
if (storage) await storage.ensureBucket();
else app.log.warn('S3_* not configured: attachment uploads are disabled');

await migrate(db, (m) => app.log.info(m));
const stopWorkers = config.runWorkers ? startWorkers(db, app.log, undefined, storage) : async () => {};

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await stopWorkers();
  await db.end();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ host: config.host, port: config.port });
