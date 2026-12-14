import path from 'node:path';
import { defineConfig } from 'vitest/config';

// The API suite: black-box tests against the Go binary (bin/fieldline, built by `npm run go:build`).
export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'frontend/src') } },
  test: {
    include: ['test/**/*.test.ts'],
    // All API tests share one Postgres test database, so files run one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://fieldline:fieldline_dev_password@127.0.0.1:57010/fieldline_test',
      TEST_S3_ENDPOINT: process.env.TEST_S3_ENDPOINT ?? 'http://127.0.0.1:57020',
    },
  },
});
