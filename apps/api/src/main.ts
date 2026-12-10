import { createDb } from '@fairshare/db';
import { serve } from '@hono/node-server';
import { resolve } from 'node:path';
import { composeApp } from './compose';
import { loadEnv, type Env } from './config/env';
import { createPool, pingDatabase } from './db/pool';
import { loadWebAssets } from './http/web';
import { createEmailSender } from './lib/email';
import { objectStoreFromEnv } from './lib/object-store';
import { createLogger } from './observability/logger';
import { flushSentry, initSentry } from './observability/sentry';

let env: Env;
try {
  env = loadEnv();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const logger = createLogger({ level: env.LOG_LEVEL, pretty: env.NODE_ENV === 'development' });
const reportError = initSentry(env);
const pool = createPool(env.DATABASE_URL, logger);
const db = createDb(pool);
const web = env.WEB_DIST_DIR ? loadWebAssets(resolve(env.WEB_DIST_DIR)) : null;
// Expenses' bills, when a bucket is configured. Nothing here runs on a timer: the sweep that retries
// unfinished deletions runs nightly (src/sweep-bills.ts), so an idle server makes no database
// connections and the platform can let it sleep.
const store = objectStoreFromEnv(env);
const app = composeApp({
  env,
  db,
  pingDatabase: (log) => pingDatabase(pool, log),
  logger,
  reportError,
  emailSender: createEmailSender(env),
  web,
  store,
});

const server = serve({ fetch: app.fetch, port: env.PORT }, ({ port }) => {
  logger.info(
    { port, env: env.NODE_ENV, appUrl: env.APP_URL, web: web?.root ?? null, bills: !!store },
    'FairShare API listening',
  );
});

// The platform sends SIGTERM before replacing the container: finish in-flight requests, close the
// pool, flush Sentry. If that hangs, exit anyway rather than be killed mid-way.
function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => {
    void pool
      .end()
      .then(() => flushSentry(2_000))
      .then(() => process.exit(0));
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
