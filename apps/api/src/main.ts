import { createDb } from '@fairshare/db';
import { serve } from '@hono/node-server';
import { resolve } from 'node:path';
import { composeApp } from './compose';
import { aiConfigFromEnv } from './modules/ai/config';
import { loadEnv, type Env } from './config/env';
import { createPool, pingDatabase } from './db/pool';
import { loadWebAssets } from './http/web';
import { createEmailSender } from './lib/email';
import { objectStoreFromEnv } from './lib/object-store';
import { startBillSweep } from './modules/receipts/bills';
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
// Expenses' bills, when a bucket is configured. The sweep deletes files whose deletion didn't finish
// and uploads never attached (docs/plans/bill-upload.md).
const store = objectStoreFromEnv(env);
const sweep = store ? startBillSweep(db, { store, log: logger }, logger) : null;
const app = composeApp({
  env,
  db,
  pingDatabase: (log) => pingDatabase(pool, log),
  logger,
  reportError,
  emailSender: createEmailSender(env),
  web,
  ai: aiConfigFromEnv(env),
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
    void (sweep?.stop() ?? Promise.resolve())
      .then(() => pool.end())
      .then(() => flushSentry(2_000))
      .then(() => process.exit(0));
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
