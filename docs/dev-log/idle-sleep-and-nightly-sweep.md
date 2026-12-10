# Staging: idle sleep and the nightly bill sweep

- **Date:** 2026-12-09
- **Status:** Done, not yet deployed. You add the GitHub secrets and variable listed below.
- **Why:** Railway's trial ends; on Railway Free the service sleeps when idle and is capped at
  0.5 GB, and Neon Free allows 100 CU-hours a month. Neon showed 24.86 CU-hours used from 1 to 8
  December, on course to run out.

## What was found

### What woke the database

- **The bill sweep, every 10 minutes, in the server** (`startBillSweep`). Neon scales its compute
  to zero 5 minutes after the last query (fixed on Free), at 0.25 CU minimum. A query every 10
  minutes kept it awake half the time: 12 hours × 0.25 CU = **3 CU-hours a day**. Bills went live
  on 1 December, so about 7.5 days × 3 ≈ 22.5 of the 24.86 CU-hours.
- Nothing else in the server runs on a timer.
- **The pg pool** already kept nothing open: `max: 10` only, so pg-pool's defaults applied
  (`min: 0`, an idle connection closed after 10 seconds). The 30–60 seconds first suggested would
  have kept connections open longer, so it stays at 10.
- **Boot needs no database:** the server started against an unreachable one and served `/` and
  `/sw.js`.
- **Outside the server:** Railway's health check runs only during a deploy, the staging smoke test
  only after one, and CI uses its own Postgres. The nightly workflow ran only Maintenance (once a
  day, about 0.02 CU-hours). There was no uptime monitor; the invariant check and backups were
  off.
- **In browsers** (people using the app, which is fine): the Activity page refetches every 60
  seconds while it's on screen; the installed app checks `/sw.js` hourly per open tab, which wakes
  Railway but not Neon.

Railway sleeps a service 5–10 minutes after it last sent anything, a database connection included.
The 10-minute sweep sat right on that edge, so it would also have kept the server awake.

### The ~450 MB at deploy

Measured locally on the production image (Sentry on, about 1,200 requests):

| Container                                                   | Node's heap limit | Peak        |
| ----------------------------------------------------------- | ----------------- | ----------- |
| Capped at 512 MB                                            | 259 MiB           | 93 MiB      |
| Capped at 1 GB                                              | 560 MiB           | 180 MiB     |
| No cap (the host has 15 GB)                                 | 4,288 MiB         | **381 MiB** |
| No cap, `--max-old-space-size=256 --max-semi-space-size=16` | 256 MiB           | 128 MiB     |
| The pre-deploy `migrate.js`                                 | —                 | 53 MiB      |

The 381 MiB is reached at boot, before any request. It isn't a leak: Node sizes its heap from the
memory the container can see, and on a big host V8 lets boot's garbage pile up before collecting.
The working set is 70–90 MiB. Railway's containers evidently see a large host, hence ~450 MB.
Under a real 0.5 GB container limit Node would adapt (93 MiB), but if Railway enforces the cap
some other way, ~450 MB at boot is too close. Sizing the heap in the `CMD` removes the doubt.

## What changed

- **The sweep left the server.** `startBillSweep`, `SWEEP_EVERY_MS` and its test are gone, and
  `main.ts` no longer starts it or waits for it on shutdown.
- **`sweepAllBills`** (`modules/receipts/bills.ts`) sweeps until nothing is left, 200 rows of each
  kind at a time, at most 50 sweeps. A file that can't be deleted ends the run, so a bucket that's
  down isn't retried 200 times. `sweepBills` now also returns `failed`.
- **`apps/api/src/sweep-bills.ts`** (`pnpm --filter @fairshare/api sweep:bills`) runs it with only
  `DATABASE_URL` and the `STORAGE_*` variables (`loadBillSweepEnv`, which shares the server's
  storage fields and their all-or-none rule).
  - It prints one line of counts.
  - Exit codes: 0 done; 1 some files couldn't be deleted (the job fails, so GitHub emails); 2 it
    couldn't run.
  - With no `STORAGE_*` at all it says bills are off and exits 0.
  - Its error line is safe for the public log: the bucket's or Postgres's message, otherwise the
    error's name and code only. A network error's message names the host (R2's has the account
    ID), and Drizzle's error quotes the query and its parameters.
- **`nightly.yml`:**
  - Maintenance installs the API's dependencies too, and runs a "Sweep bills" step after "Forget
    old data", with `MAINTENANCE_DATABASE_URL` and four new secrets. The step runs even if the
    first one failed.
  - The invariant check now runs after Maintenance (`needs`, and `!cancelled()` so it still runs
    when Maintenance failed or is off), so an unfinished deletion it reports is one tonight's sweep
    couldn't do.
- **No sweep at boot:** on Free every wake is a boot, and some wakes (the hourly `/sw.js` check, a
  static page) need no database. Deletions happen in the request right after the commit; the
  sweep only retries failures and clears abandoned uploads.
- **`db/pool.ts`:** `min: 0` and `idleTimeoutMillis: 10_000` written out, with why. Same behaviour.
- **`Dockerfile`:** `CMD` adds `--max-old-space-size=256 --max-semi-space-size=16`.
- **Privacy notice:** an unattached bill "is deleted within two days" (was "about a day later");
  `LEGAL_UPDATED` is 9 December 2026. The row is marked at the first nightly run after 24 hours,
  so 24–48 hours (a few hours more when GitHub starts the scheduled run late), and the `incoming/`
  lifecycle rule deletes the file itself 1 day after upload, on Cloudflare's own daily schedule.
- **Docs:**
  - ARCHITECTURE: the sweep, the rate limits restarting after a sleep, a new "Idle" deployment
    note, the reason for one replica (now only the rate limits), and a plan-corrections row;
  - `operations.md`: the overview table, section 1 (runs after Maintenance), section 6 (the two
    steps, the four secrets, a token of its own), section 8 (the sweep, when deletions fail,
    rotating a token);
  - `deploy-staging.md`: the Replicas and Serverless rows, a memory note, and "On Railway's Free
    plan";
  - `plans/bill-upload.md`: a note where the sweep was planned in the server.

## Sleeping and waking on Railway Free

- **Rate limits** (ours and Better Auth's, all in memory) start again after a sleep. A sleep only
  follows 5 or more quiet minutes, when every 1-minute window has passed; only the sign-in code
  limit (3 per email per 10 minutes) loses anything, at worst 6 codes in about 15 minutes.
  Acceptable on staging; production should be always on.
- **The first request after a sleep** waits for the container: the server answered its health
  check 1.8 s after its container started here, plus Railway's own start. Railway warns it may get
  a `502`; a reload fixes it.
- **The smoke test** runs right after a deploy, while the service is awake, and waits up to 60
  seconds for `/api/health` anyway.
- **Pre-deploy migrations and the health check** belong to a deploy, not a wake. Railway's docs
  don't say so outright: check that the first wake's log has no `Migrations…` line.

## Verification

- `pnpm check`: format, lint, typecheck, build, and every package's tests: core 269, contracts
  295, api-client 68, db 120, web 187, api 610. The first run had three failures, all SeaweedFS
  answering 500 because its 8 volume slots were used (the known B1 test-setup problem). Deleting
  the empty `fairshare-e2e` collection freed them; the run after was green. The final run, after
  the last change to `sweep-bills.ts`, was green except `bills.s3.test.ts` (SeaweedFS's 500 again,
  with two test buckets needing slots at once); that file and `object-store.test.ts` pass on
  their own, 10 of 10.
- New tests: `sweepAllBills` sweeps batch after batch until nothing is left; it stops at the first
  failed deletion and at `maxSweeps`; `loadBillSweepEnv` needs the database and all four or none
  of the bucket's variables.
- **The script end to end**, against a scratch database and bucket, as a login in `fairshare_app`
  (as the nightly job connects):
  - one upload over a day old, one deletion left unfinished, one fresh upload: `{"abandoned":1,"deleted":2,"failed":0,"sweeps":1}`, exit 0; both files gone, the fresh one kept; a second run found nothing;
  - wrong secret key: `failed: 1`, `(Object storage delete failed with HTTP 403)`, exit 1;
  - unreachable bucket: `(TypeError (ENOTFOUND))`, exit 1, no host printed;
  - database down: `Error (ECONNREFUSED)`, exit 2; wrong password: `password authentication
failed for user "…" (28P01)`, exit 2;
  - a `fairshare_readonly` login: `permission denied for table receipts (42501)`, exit 2;
  - no `STORAGE_*`: "Bills are off", exit 0; only `STORAGE_BUCKET`: names the three missing,
    exit 2.
- **The nightly job's commands** in a clean copy of the repository: the filtered install
  (`--filter @fairshare/db... --filter @fairshare/api...`) took 8 s, and `sweep:bills` ran.
- **The workflow** parses, with the step, its secrets and the invariant job's `needs` as
  intended. actionlint wasn't run: running its Docker image was blocked here.
- **The rebuilt image** (`CMD` with the heap flags): 120 MiB at boot and 128 MiB after 1,200
  requests with no cap (was 381), 124 MiB capped at 512 MB. `scripts/smoke-test.sh` passed against
  it, and its log had no `bills swept`.
- **Idle connections:** one connection after a few requests, none 12 seconds later
  (`pg_stat_activity`).

## You do

1. **GitHub → Settings → Secrets and variables → Actions → Secrets**, the same values as Railway's
   variables of the same names: `STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`,
   `STORAGE_SECRET_ACCESS_KEY`. Better with a second R2 token (operations.md, section 8, step 2).
2. **The invariant check** (operations.md, section 1): a `fairshare_readonly` login on Neon's
   `staging` branch, secret `INVARIANTS_DATABASE_URL`, variable `INVARIANT_CHECK_ENABLED` = `true`.
3. Commit and push. After the deploy: Actions → Nightly → Run workflow; Maintenance prints two
   lines and the invariant check one, all counts zero or more with `failed: 0`.
4. Over the next day: Neon's usage graph flattens; the Railway service shows as sleeping after
   about 10 quiet minutes once on Free.
