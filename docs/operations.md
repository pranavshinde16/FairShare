# Operations

How FairShare's database is checked and backed up, and how to restore it, and how the services
around it (the bills bucket) are set up. The scheduled parts run from GitHub Actions,
and each stays off until you switch it on, so nothing touches a database that hasn't been set up
for it.

**Passwords, connection strings, access keys and the backup passphrase go only into GitHub's
Secrets and the provider dashboards, never into the repository or a chat.** The repository is
public, and so are its Actions logs: the jobs print counts only, never data.

| What                                 | Where                                                                                           | When                               |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- | ---------------------------------- |
| Invariant check (Blueprint 9.2)      | `.github/workflows/nightly.yml`                                                                 | Every night, after Maintenance     |
| Maintenance (forgetting, bill sweep) | `.github/workflows/nightly.yml`                                                                 | Every night, 03:00 India time      |
| Database backup                      | `.github/workflows/nightly.yml`                                                                 | Every night, 03:00 India time      |
| Restore test                         | `.github/workflows/restore-test.yml`                                                            | 1 January, April, July and October |
| Scripts behind them                  | `scripts/backup/`, `packages/db/src/scripts/check-invariants.ts`, `apps/api/src/sweep-bills.ts` | Also runnable by hand              |

GitHub emails a failed scheduled run to whoever last changed the workflow file. That email is the
alert: a failure means look today.

## 1. The nightly invariant check

It reads the database for anything that should be impossible (ARCHITECTURE.md, "Financial
invariants"). In a correct system every count is always zero.

| Count                        | Finds                                                                          | Invariant |
| ---------------------------- | ------------------------------------------------------------------------------ | --------- |
| `transactionSums`            | A transaction whose payers or shares don't add up to its amount                | I1–I3     |
| `groupNets`                  | A group whose balances don't sum to zero in some currency                      | I6        |
| `inactiveMembers`            | A live transaction written after someone in it left the group                  | I8        |
| `claimedInSplitInput`        | A live expense whose split input still names a claimed placeholder             | I12       |
| `receiptLinks`               | An expense whose bill was uploaded in another group                            | I13       |
| `deletedExpenseReceipts`     | A deleted expense whose bill wasn't marked for deletion                        | I14       |
| `unfinishedReceiptDeletions` | A bill whose deletion was decided over a day ago and whose file is still there | —         |

### Set it up

1. **A read-only login.** In Neon, open the **SQL Editor** on the branch to check (database
   `neondb`) and run, with a password made by `openssl rand -hex 24`:

   ```sql
   CREATE ROLE fairshare_invariants LOGIN PASSWORD '<the password>' IN ROLE fairshare_readonly;
   ```

   `fairshare_readonly` (migration 0003) can read every table and write nothing. Neon doesn't show
   a password set with SQL, so build the connection string yourself: the branch's **direct** (not
   `-pooler`) host, user `fairshare_invariants`, database `neondb`, `?sslmode=require`.

2. **GitHub** (Settings → Secrets and variables → Actions):
   - Secret `INVARIANTS_DATABASE_URL`: that connection string.
   - Variable `INVARIANT_CHECK_ENABLED`: `true`.

3. **Try it now:** Actions → Nightly → Run workflow. It runs after the Maintenance job (so it sees
   the night's bill sweep done) and prints one line such as
   `{"checkedAt":"2026-12-01T21:30:04.512Z","transactionSums":0,"groupNets":0,"inactiveMembers":0,"claimedInSplitInput":0,"receiptLinks":0,"deletedExpenseReceipts":0,"unfinishedReceiptDeletions":0}`.

### When it finds something

The job prints counts only. To see which transactions and groups are involved, run the check
yourself with the same connection string:

```bash
DATABASE_URL='<INVARIANTS_DATABASE_URL>' pnpm --filter @fairshare/db exec tsx src/scripts/check-invariants.ts --details
```

A finding is a bug that got past core, the service and the database's own triggers. Don't edit
the data by hand first. Record what was found, find how it was written (the transaction's history,
`GET /transactions/:id/history`, and the server logs around its `created_at` or `updated_at`), and
fix the cause.

What each count means when it isn't zero:

- **`transactionSums`, `groupNets`, `inactiveMembers`:** a bug in how money was written. Follow
  the steps above; balances shown to people may be wrong until it's fixed.
- **`claimedInSplitInput` (I12)** has a ready repair. The pre-deploy step repairs these on every
  deploy (`node dist/migrate.js` prints `Split inputs naming a claimed placeholder: N repaired.`),
  so a finding after a deploy means a claim path that skips `rewriteSplitInputs`. To repair
  without deploying, run `pnpm --filter @fairshare/api repair:split-inputs` with
  `MIGRATION_DATABASE_URL` (the owner role) set.
- **`receiptLinks` (I13):** a bill attached to an expense in a group other than the one it was
  uploaded to, so people who shouldn't may see it. Attaching checks the group, and a claim that
  moves expenses between friendships moves their bills (`claims/merge.ts`); look for a path that
  moves expenses without them. Until it's fixed, removing the bill from the expense (an edit)
  takes it out of view.
- **`deletedExpenseReceipts` (I14):** an expense was deleted but its bill wasn't marked, so its
  file is still kept, against the privacy notice. Deleting an expense marks its bill in the same
  transaction; look for a path that sets `transactions.deleted_at` without
  `markBillsDeleted`. The bill is already hidden with its expense; restoring the expense shows it
  again until the cause is fixed.
- **`unfinishedReceiptDeletions`:** the bill sweep is failing, so files that should be gone are
  still in the bucket (they're never served once marked). Check the bucket's credentials and the
  server logs: section 8, "When deletions fail".

## 2. Nightly backups

`scripts/backup/backup.sh` runs `pg_dump` (custom format, compressed) in a Postgres 17 container,
so its version matches the server's, and encrypts the dump with AES-256 under a passphrase before
it leaves the runner. `scripts/backup/storage.sh` uploads it to S3-compatible storage, named by
date (`fairshare/2026-11-13T213000Z.dump.gpg`), and deletes backups older than 30 days.

Neon also keeps its own history (point-in-time restore, within your plan's retention window).
These backups are the second copy: outside Neon, kept for 30 days, and tested.

### Set it up

1. **Storage.** Cloudflare R2 works well (10 GB free, no charge for downloads); Backblaze B2 or
   AWS S3 work the same way.
   - Create a bucket, e.g. `fairshare-backups`. Keep it private.
   - Create an API token limited to that bucket, with object read and write. Note its access key
     ID and secret access key.
   - The S3 endpoint is shown with the bucket, e.g. `https://<account id>.r2.cloudflarestorage.com`.

2. **A passphrase.** Make one with `openssl rand -base64 32` and **store a copy in your password
   manager first**. Without it no backup can ever be restored, and GitHub won't show a secret
   again once saved.

3. **GitHub** (Settings → Secrets and variables → Actions):

   | Kind     | Name                          | Value                                                         |
   | -------- | ----------------------------- | ------------------------------------------------------------- |
   | Secret   | `BACKUP_DATABASE_URL`         | Neon's `neondb_owner` string, **direct** host (not `-pooler`) |
   | Secret   | `BACKUP_PASSPHRASE`           | The passphrase                                                |
   | Secret   | `BACKUP_S3_ACCESS_KEY_ID`     | The token's access key ID                                     |
   | Secret   | `BACKUP_S3_SECRET_ACCESS_KEY` | The token's secret access key                                 |
   | Variable | `BACKUP_S3_BUCKET`            | `fairshare-backups`                                           |
   | Variable | `BACKUP_S3_ENDPOINT`          | The S3 endpoint                                               |
   | Variable | `BACKUPS_ENABLED`             | `true`                                                        |

   The owner is needed because `pg_dump` also reads sequences and Drizzle's migration table, which
   `fairshare_readonly` can't.

4. **Try it now:** Actions → Nightly → Run workflow, then Actions → Restore test → Run workflow.
   The restore test should end with `Restore check passed.`

## 3. The restore test

Every quarter (or by hand), `.github/workflows/restore-test.yml` downloads the newest backup and
runs `scripts/backup/restore-check.sh`, which restores it into a throwaway Postgres 17 and checks
that:

- the restore finished with no errors;
- every migration in the code is in the backup;
- every trigger came back (the ledger checks and the append-only activity log);
- the invariant check finds nothing.

It prints each table's row count, which you can compare with the live database.

## 4. Restoring for real

If the database is lost or damaged and Neon's own point-in-time restore can't help:

1. **Stop writes.** In Railway, scale the service to zero, so nothing writes while you restore.
2. **Get the backup** from the bucket (the newest, or the last one before the damage).
3. **Restore into a new, empty database** (in Neon, a new branch or project; Postgres 17). As its
   owner, create the two group roles first, since roles aren't in a dump:

   ```sql
   CREATE ROLE fairshare_app NOLOGIN;
   CREATE ROLE fairshare_readonly NOLOGIN;
   ```

   Then decrypt and restore (Docker, so the tools are version 17):

   ```bash
   gpg --decrypt fairshare-2026-11-13T213000Z.dump.gpg |
     docker run --rm -i -e DATABASE_URL postgres:17-alpine \
       sh -c 'pg_restore --no-owner --exit-on-error -d "$DATABASE_URL"'
   ```

   with `DATABASE_URL` set to the new database's owner string. gpg asks for the passphrase.

4. **Re-create the logins** in the new database: `fairshare_api` (the app) and
   `fairshare_invariants` (the nightly check), as in
   [deploy-staging.md](deploy-staging.md#1-neon-database) and section 1 above.
5. **Check it:** run the invariant check with `--details` against the new database. Every count
   must be zero.
6. **Point the app at it:** update `DATABASE_URL` and `MIGRATION_DATABASE_URL` in Railway, and
   the GitHub secrets. Scale back to one replica. The pre-deploy migration step is a no-op on a
   restored database, apart from its split-input repair, which fixes any claims older than that
   repair if the backup predates it.
7. **Sessions:** they're in the database, so people stay signed in unless the backup is older than
   their last sign-in.

Anything written between the backup and the failure is lost. Note when that window was, so people
can re-enter what's missing.

## 5. Restore drill record

| Date       | Source                                    | Result                                                                                                                                                                                                                                                                                           |
| ---------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-11-13 | Local copy (the end-to-end test database) | Backed up, encrypted, uploaded to S3-compatible storage (SeaweedFS), pruned (a planted 40-day-old backup deleted, the new one kept), downloaded, restored. 4 of 4 migrations, all 5 triggers, invariants clean, every table's row count identical to the source. A wrong passphrase was refused. |

Add a row after each quarterly restore test, and after the first one against production.

## 6. Nightly maintenance

Two steps, each printing one line of counts:

- **Forget old data:** forgets what was sent to an AI provider (`ai_requests.input_text`) 30 days
  after it was sent. Account deletion clears a person's at once; this catches everyone else's.
  Nothing sends text to a provider since typed entry was removed (2026-12-01), but sentences sent
  before then are still forgotten on time, and receipt scanning will rely on it. It prints
  `{"ranAt":"…","aiInputsPurged":3}`.
- **Sweep bills:** finishes bill file deletions that failed and deletes uploads never attached
  within a day (section 8, "The sweep"). It prints
  `{"ranAt":"…","abandoned":1,"deleted":1,"failed":0,"sweeps":1}`, or that bills are off when
  none of the `STORAGE_*` secrets is set. It runs even if the first step failed.

### Set it up

1. **A login that may update those rows.** In Neon's SQL Editor (database `neondb`), with a new
   password from `openssl rand -hex 24`:

   ```sql
   CREATE ROLE fairshare_maintenance LOGIN PASSWORD '<the password>' IN ROLE fairshare_app;
   ```

   The connection string: the branch's **direct** host, user `fairshare_maintenance`, database
   `neondb`, `?sslmode=require`.

2. **GitHub:** secret `MAINTENANCE_DATABASE_URL` (that string) and variable
   `MAINTENANCE_ENABLED` = `true`.

3. **The bills bucket** (once bills are on), as four more **secrets**, with the same values as the
   Railway variables of the same names (section 8, setup step 5):
   - `STORAGE_ENDPOINT`
   - `STORAGE_BUCKET`
   - `STORAGE_ACCESS_KEY_ID`
   - `STORAGE_SECRET_ACCESS_KEY`

   All four or none: with only some, the step fails and names what's missing. `STORAGE_REGION`
   isn't needed (it defaults to `auto`). A token of its own is better than Railway's: make a second
   one exactly like setup step 2 in section 8, so either can be revoked without breaking the other.

4. **Try it now:** Actions → Nightly → Run workflow, and check the Maintenance job's two lines. By
   hand, with `DATABASE_URL` (and the `STORAGE_*` variables) set:
   `pnpm --filter @fairshare/db maintenance` and `pnpm --filter @fairshare/api sweep:bills`.

Until it's on, inputs older than 30 days aren't forgotten: turn it on before any AI provider is
used again.

## 7. AI providers (not in use)

Typed entry, the only feature that called an AI provider, was removed on 2026-12-01. The provider
layer stays for receipt scanning (ARCHITECTURE.md, "AI layer (not in use)"), so nothing here needs
setting up now:

- **The `AI_*` variables** may be left in Railway or removed; nothing calls a provider either way.
  When set, they're still checked at start, so a malformed value still stops the server.
- **Groq and Cloudflare keys** made for typed entry can be revoked, and made again when receipt
  scanning is set up.

## 8. Bills on Cloudflare R2

Photos and PDFs of bills attached to expenses are kept in an S3-compatible bucket: Cloudflare R2 on
staging and production, SeaweedFS from `docker-compose.yml` locally and in CI (ARCHITECTURE.md,
"Bills"). Without the `STORAGE_*` variables, bills are off: the app doesn't offer them, and
everything else works.

Browsers upload straight to the bucket with a URL the API signs for one file, its type and its
exact size, valid for 5 minutes. The API copies an upload from `incoming/<id>` to `kept/<id>` when
it's attached to an expense, serves it to the expense's group itself, and deletes it from the
bucket when the rules in the privacy notice say so.

### Set it up

1. **A bucket of its own.** In the Cloudflare dashboard, **R2 → Create bucket**: `fairshare-receipts`
   (staging; give production its own later), in the location closest to the app (Asia-Pacific).
   Keep it private: no public access and no custom domain. Don't reuse `fairshare-backups`: the
   two have different readers, lifetimes and lifecycle rules.

2. **An API token for this bucket only.** **R2 → Manage R2 API Tokens → Create API token**:
   - Permissions: **Object Read & Write**;
   - Specify bucket(s): **Apply to specific buckets only** → `fairshare-receipts`;
   - TTL: forever (rotate it by hand, below).

   Note its **access key ID** and **secret access key** (shown once). This is a different token
   from the backups token: neither should be able to touch the other's bucket.

3. **CORS**, so the app's pages may upload. The bucket → **Settings → CORS policy → Add CORS
   policy**, with `APP_URL` exactly (scheme and host, no trailing slash):

   ```json
   [
     {
       "AllowedOrigins": ["https://fairshareapi-staging.up.railway.app"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["Content-Type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   Nothing else: downloads go through the API, never from the bucket to the browser. When
   `APP_URL` changes (a custom domain), change this origin too, or every upload fails.

4. **A lifecycle rule on `incoming/`,** as a backstop. The bucket → **Settings → Object lifecycle
   rules → Add rule**: name `incoming-1-day`, prefix `incoming/`, **Delete uploaded objects after
   1 day**. Never a rule on `kept/`: those are the bills on expenses, deleted only by the app.
   The app already deletes uploads never attached after a day (`abandoned`); the rule catches any
   it misses.

5. **Railway's service variables:**

   ```text
   STORAGE_ENDPOINT=https://<account ID>.r2.cloudflarestorage.com
   STORAGE_BUCKET=fairshare-receipts
   STORAGE_ACCESS_KEY_ID=<the token's access key ID>
   STORAGE_SECRET_ACCESS_KEY=<the token's secret access key>
   STORAGE_REGION=auto
   ```

   The endpoint is shown on the bucket's page under **S3 API**, without the bucket name at the end.
   The first four go together: the server refuses to start with only some of them, and names what's
   missing in the deploy log. The CSP allows uploads to the endpoint's origin from the next deploy.

### Check it's on

- **The deploy log:** `FairShare API listening` shows `"bills":true`.
- **The features route:** signed in, open `<APP_URL>/api/v1/features` in the browser. It answers
  `{"receipts":true,…}`.
- **In the app:** add an expense with a photo of a bill, save it, and open it: the photo shows.
  The bucket's object list (R2 → the bucket → Objects) has it under `kept/`, and nothing left
  under `incoming/` for it. Delete the expense: within a few seconds the object is gone.
- The rest of the manual checks are in [deploy-staging.md](deploy-staging.md#8-check-it-works).

### The sweep

Deleting a bill is two steps: its row is marked in the same database transaction as the change
that deletes it (from then on it's never served), and the file is deleted from the bucket right
after the commit. The sweep finishes what the second step missed, and marks uploads never attached
within 24 hours as `abandoned`. It runs **nightly**, as the Maintenance job's "Sweep bills" step
(section 6), and works through everything pending, 200 rows at a time. A file that can't be
deleted ends the run and fails the job (exit 1), so GitHub's failed-run email is the first alert.

It isn't in the server on purpose. It used to run there every 10 minutes, and each run woke the
Neon database for 5 minutes: about 3 CU-hours a day of Neon Free's 100 a month. It also kept an
idle server from sleeping on Railway Free. So a deletion that fails in the request waits until the
next night (up to about a day, more when GitHub starts the scheduled run late), and an unattached
upload is marked within two days of its upload. The `incoming/` lifecycle rule (setup step 4)
deletes its file on the same timescale, whichever comes first.

Two sweeps at once (a run by hand during the nightly one) do nothing wrong: rows are claimed with
`SKIP LOCKED`, and deleting a file twice is harmless.

### When deletions fail

The signs: the nightly Maintenance job failing at "Sweep bills" with `N bill file(s) couldn’t be
deleted yet (<the error>)`, the nightly check's `unfinishedReceiptDeletions` above zero, and in the
server logs `bills’ files couldn’t be deleted yet; the sweep will retry` or `a bill’s file
couldn’t be deleted yet; will retry`, each with the error.

1. **The token:** revoked, expired, or limited to another bucket gives `403`. Make a new one
   (setup step 2) and update both key variables where that token is used: Railway, or the GitHub
   secrets (section 6, step 3).
2. **The variables:** a wrong `STORAGE_ENDPOINT` gives DNS or connection errors; a wrong
   `STORAGE_BUCKET` gives `404 NoSuchBucket`.
3. **R2 itself:** Cloudflare's status page, for an outage.
4. **Bills switched off:** with the `STORAGE_*` secrets removed from GitHub, deletions are still
   marked but the sweep has no bucket, so the count grows a day later. Put them back, or expect it.

Once fixed, run the sweep now (Actions → Nightly → Run workflow): it deletes everything pending,
and the invariant check after it is back to zero. To see what's pending, as the read-only role:

```sql
SELECT id, deleted_reason, delete_requested_at FROM receipts
WHERE delete_requested_at IS NOT NULL AND file_deleted_at IS NULL
ORDER BY delete_requested_at;
```

Don't clear `delete_requested_at` or delete rows by hand: the marked bills are what the sweep
works through, and the app has no DELETE on the table anyway.

**Uploads failing** (people see "The bill didn't upload"): usually CORS. The browser's console
names the blocked origin; compare it with the bucket's CORS policy and `APP_URL`.

**Rotating a token:** create the new one, set both key variables where the old one is used (Railway,
which redeploys, or the GitHub secrets), then delete the old token in R2.

**This bucket isn't backed up,** by design: bills are kept only as long as their expense needs
them, and a backup would keep deleted ones for 30 days more. Losing the bucket loses the bills; the
expenses stay correct.

## 9. Other settings

- **Privacy contact.** `/privacy` and `/terms` show `VITE_CONTACT_EMAIL` if it's set (a Docker
  build argument; set it in Railway's service variables, which Railway passes to the build), and
  otherwise the project's GitHub page. Set it before the app is public: privacy requests need a
  private address.
