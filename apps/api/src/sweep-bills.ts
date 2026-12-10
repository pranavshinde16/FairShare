// `pnpm --filter @fairshare/api sweep:bills`: the nightly bill sweep (.github/workflows/nightly.yml,
// "Maintenance"). Deletes the files whose deletion was decided but didn't finish, and uploads never
// attached within a day (modules/receipts/bills.ts). It runs here, not on a timer in the server, so
// an idle server neither wakes the database nor stays awake itself.
//
// Needs DATABASE_URL (a login role in fairshare_app, which may update receipts) and the same four
// STORAGE_ variables as the server; with none of them, bills are off and there's nothing to sweep.
// The job's logs are public: it prints counts and an error's kind, never IDs, keys or addresses.
// Exit codes: 0 done, 1 some files couldn't be deleted (they're retried the next night), 2 it
// couldn't run.

import { createDb } from '@fairshare/db';
import pg from 'pg';
import { loadBillSweepEnv, type BillSweepEnv } from './config/env';
import { objectStoreFromEnv, StorageError } from './lib/object-store';
import { sweepAllBills } from './modules/receipts/bills';

const codeOf = (value: unknown) => {
  const code = (value as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
};

/**
 * What kind of error it was, safe for a public log. The bucket's and Postgres's own messages are
 * kept ("…failed with HTTP 403", "permission denied for table receipts"); anything else is its name
 * and system code only, since a network error's message names the host (R2's has the account ID).
 */
function errorKind(err: unknown): string {
  if (!(err instanceof Error)) return 'non-error thrown';
  // Drizzle wraps the driver's error in one that quotes the query and its parameters (its name is
  // plain "Error", so it's known by its `query`).
  const inner = 'query' in err && err.cause instanceof Error ? err.cause : err;
  if (inner instanceof StorageError) return inner.message;
  const code =
    codeOf(inner) ??
    codeOf(inner.cause) ??
    (inner instanceof AggregateError ? codeOf(inner.errors[0]) : undefined);
  // A Postgres error (pg's DatabaseError, matched by shape: tsx can load pg twice): a severity and
  // a five-character SQLSTATE.
  if (typeof (inner as { severity?: unknown }).severity === 'string' && code?.length === 5) {
    return `${inner.message} (${code})`;
  }
  return code ? `${inner.name} (${code})` : inner.name;
}

let env: BillSweepEnv;
try {
  env = loadBillSweepEnv();
} catch (err) {
  console.error((err as Error).message);
  process.exit(2);
}

const store = objectStoreFromEnv(env);
if (!store) {
  console.log('Bills are off (no STORAGE_ variables): nothing to sweep.');
  process.exit(0);
}

// What went wrong first, for the message.
let firstError: string | null = null;
const note = (obj: unknown) => {
  firstError ??= errorKind((obj as { err?: unknown } | undefined)?.err);
};

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
try {
  const counts = await sweepAllBills(createDb(pool), { store, log: { warn: note, error: note } });
  console.log(JSON.stringify({ ranAt: new Date().toISOString(), ...counts }));
  if (counts.failed > 0) {
    console.error(
      `${counts.failed} bill file(s) couldn’t be deleted yet (${firstError}). See docs/operations.md, ` +
        'section 8, "When deletions fail".',
    );
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`The bill sweep couldn’t run: ${errorKind(err)}`);
  process.exitCode = 2;
} finally {
  await pool.end();
}
