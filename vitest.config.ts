import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // All API tests share one Postgres test database, so files run one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://jms:jms_dev_password@127.0.0.1:57010/jms_test',
      TEST_S3_ENDPOINT: process.env.TEST_S3_ENDPOINT ?? 'http://127.0.0.1:57020',
    },
  },
});
