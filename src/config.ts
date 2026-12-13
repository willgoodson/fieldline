export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  tokenSecret: string;
  tokenTtlSeconds: number;
  /** Sliding lifetime of a person's refresh token (a signed-in device), in days. */
  refreshTtlDays: number;
  runWorkers: boolean;
  logLevel: string;
}

/** Local policy: services only bind inside this port range. */
export const PORT_MIN = 57000;
export const PORT_MAX = 57500;

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const config: Config = {
    host: env.JMS_HOST ?? '127.0.0.1',
    port: Number(env.JMS_PORT ?? PORT_MIN),
    databaseUrl: required('DATABASE_URL', env.DATABASE_URL),
    tokenSecret: required('JMS_TOKEN_SECRET', env.JMS_TOKEN_SECRET),
    tokenTtlSeconds: Number(env.JMS_TOKEN_TTL_SECONDS ?? 3600),
    refreshTtlDays: Number(env.JMS_REFRESH_TTL_DAYS ?? 30),
    runWorkers: (env.JMS_RUN_WORKERS ?? 'true') !== 'false',
    logLevel: env.LOG_LEVEL ?? 'info',
    ...overrides,
  };
  if (config.port < PORT_MIN || config.port > PORT_MAX) {
    throw new Error(`JMS_PORT must be within ${PORT_MIN}-${PORT_MAX}, got ${config.port}`);
  }
  if (!(config.refreshTtlDays > 0)) throw new Error('JMS_REFRESH_TTL_DAYS must be a positive number of days');
  if (config.tokenSecret.length < 32) throw new Error('JMS_TOKEN_SECRET must be at least 32 characters');
  return config;
}
