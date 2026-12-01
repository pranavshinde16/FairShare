// Starts the production build for the end-to-end tests: a fresh, migrated `fairshare_e2e`
// database, then the API serving the built web app, in production mode, sending email to Mailpit,
// keeping bills in its own bucket on the local SeaweedFS (docker-compose.yml), and reading typed
// sentences with a local stand-in for the AI provider (llm-stub.ts).

import { AwsClient } from 'aws4fetch';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startLlmStub } from './llm-stub.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PORT = process.env.E2E_PORT ?? '3100';
// The same server the integration tests use (docker-compose.yml locally, a service in CI).
const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://fairshare:fairshare@localhost:5433/fairshare_test';
const DATABASE = 'fairshare_e2e';
const databaseUrl = Object.assign(new URL(ADMIN_URL), { pathname: `/${DATABASE}` }).toString();

const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${DATABASE}`);
await admin.end();

const migrated = spawnSync('pnpm', ['--filter', '@fairshare/db', 'migrate'], {
  cwd: ROOT,
  env: { ...process.env, DATABASE_URL: databaseUrl },
  stdio: 'inherit',
});
if (migrated.status !== 0) process.exit(migrated.status ?? 1);

// Bills: a bucket of the e2e server's own, so its uploads never mix with development's. The
// container allows uploads from this port (its ALLOWED_ORIGINS).
const STORAGE_ENDPOINT = process.env.TEST_STORAGE_ENDPOINT ?? 'http://localhost:8333';
const STORAGE_BUCKET = 'fairshare-e2e';
const storage = { accessKeyId: 'fairshare', secretAccessKey: 'fairshare-local-only' };
const bucket = await new AwsClient({ ...storage, service: 's3', region: 'auto' }).fetch(
  `${STORAGE_ENDPOINT}/${STORAGE_BUCKET}`,
  { method: 'PUT' },
);
// 409: it's there from an earlier run.
if (!bucket.ok && bucket.status !== 409) {
  throw new Error(
    `Couldn't create the e2e bucket (${bucket.status}). Is SeaweedFS up (pnpm db:up)?`,
  );
}

const LLM_STUB_PORT = Number(PORT) + 99;
const stub = await startLlmStub(LLM_STUB_PORT);

const server = spawn('node', ['--enable-source-maps', 'apps/api/dist/main.js'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT,
    DATABASE_URL: databaseUrl,
    APP_URL: `http://localhost:${PORT}`,
    AUTH_SECRET: 'e2e-only-secret-not-used-anywhere-else',
    MAILPIT_URL: process.env.MAILPIT_URL ?? 'http://localhost:8025',
    WEB_DIST_DIR: 'apps/web/dist',
    LOG_LEVEL: 'warn',
    // Each test sends its own X-Real-IP, so Better Auth's per-IP limits don't pool all tests.
    CLIENT_IP_HEADERS: 'x-real-ip',
    // Typed entry's provider: the stub, through the real OpenAI-compatible client.
    AI_PRIMARY_PROVIDER: 'stub',
    AI_PRIMARY_BASE_URL: `http://127.0.0.1:${LLM_STUB_PORT}/v1`,
    AI_PRIMARY_API_KEY: 'stub-key',
    AI_PRIMARY_TEXT_MODEL: 'stub-model',
    STORAGE_ENDPOINT,
    STORAGE_BUCKET,
    STORAGE_ACCESS_KEY_ID: storage.accessKeyId,
    STORAGE_SECRET_ACCESS_KEY: storage.secretAccessKey,
  },
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.kill(signal));
}
server.on('exit', (code) => {
  stub.close();
  process.exit(code ?? 0);
});
