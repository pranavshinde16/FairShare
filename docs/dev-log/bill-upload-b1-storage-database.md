# Bill upload B1: storage and database

- **Date:** 2026-12-01
- **Status:** Done. The database can hold bills and link one to an expense, and the bucket code is
  in place and tested against local S3. Nothing uses either yet: the routes come in B2 and the
  screens in B3.
- **Plan reference:** `docs/plans/bill-upload.md`, B1.

## What was built

### Brought back from the paused receipt-scanning work

The receipt-scanning work is in `git stash`. These files were taken from it unchanged except for
comments, so reapplying the stash later doesn't conflict over them:

- **`apps/api/src/lib/object-store.ts`:**
  - SigV4 through `aws4fetch` 1.0.20, with path-style URLs;
  - presigned PUTs that sign the content type and exact length;
  - `head`, `get`, `copy` and `delete`, where deleting is idempotent;
  - a memory store for tests;
  - `objectStoreFromEnv`.
- **`apps/api/src/lib/jpeg.ts`:** checks a JPEG and reads its size, and strips Exif with GPS, XMP,
  IPTC and comments while keeping the colour profile.
- **Their tests and fixtures,** and the test receipt `e2e/fixtures/receipts/thalassa.*` with its
  render script.
- **`docker/seaweedfs/`:** the start script and the local-only credentials.

### Configuration and local services

- **`STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`**
  (all four or none) and **`STORAGE_REGION`** (default `auto`), in `config/env.ts`, with tests.
- **`docker-compose.yml` gains SeaweedFS 4.54.** It creates the bucket `fairshare-receipts`, and
  its CORS allows ports 5173, 3000 and 3100. `pnpm db:up` starts it with Postgres and Mailpit.
- **CI's check job starts it** for the object store's test.
- **`.env.example` and the README** list the new variables and service.

### Migration `0004_receipts.sql` (generated)

The `receipts` table (`packages/db/src/schema/receipts.ts`):

| Column                                  | Meaning                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `id`                                    | Made on the device, so starting an upload twice is one upload                   |
| `group_id`, `uploaded_by`               | The group and the person                                                        |
| `content_type`                          | `image/jpeg` (a photo, re-encoded on the device) or `application/pdf`           |
| `byte_length`                           | 1 byte to 5 MB, as declared; the file is checked against it before attaching    |
| `file_name`                             | A PDF's name, up to 120 characters                                              |
| `storage_key`                           | `incoming/<id>` until attached, then `kept/<id>`; null once the file is deleted |
| `attached_at`                           | When the file was checked and attached to an expense                            |
| `delete_requested_at`, `deleted_reason` | Deleting decided, and why                                                       |
| `file_deleted_at`                       | The file is gone from the bucket                                                |

- **The CHECKs:**
  - the content types, size and name length;
  - a reason exactly when deleting was decided;
  - a file deleted only after that;
  - `storage_key` null exactly when the file is deleted.
- **Indexes:** by uploader and age (for the per-person limit), and two partial indexes for the
  sweep: deletions not yet done, and uploads not attached.
- **`transactions.receipt_id`:** unique, references `receipts`, expenses only.

### Migration `0005_receipts_access.sql` (written by hand)

- `fairshare_app` may SELECT, INSERT and UPDATE `receipts`, but not DELETE: rows are kept, and
  deleting a bill deletes its file.
- `fairshare_readonly` may SELECT it.

### Nightly invariant check

| Check                          | Finds                                                                     |
| ------------------------------ | ------------------------------------------------------------------------- |
| `receiptLinks` (I13)           | An expense whose bill was uploaded in another group                       |
| `deletedExpenseReceipts` (I14) | A deleted expense whose bill wasn't marked for deletion (decision 5)      |
| `unfinishedReceiptDeletions`   | A file deletion decided over a day ago and not done: the sweep is failing |

### Your local database

Dropped and recreated, as agreed (decision 9). It had the stashed receipt-scanning migrations
(seven, plus pg-boss). Then it was migrated to the six migrations here and reseeded with the Goa
Trip demo. The nightly checks find nothing.

## Decisions and deviations

1. **Two migrations, not one.** The grants need hand-written SQL, as in every earlier phase, so
   0004 is generated and 0005 holds the grants. The plan said "migration 0004" for both.
2. **`file_deleted_at`, not the stash's `image_deleted_at`,** because a bill can be a PDF. The
   column is also new: `attached_at` (scanning used `uploaded_at` for "uploaded and queued").
   Renaming is part of reapplying the stash.
3. **No status column.** A bill is either waiting to be attached, attached, or deleted, which
   `attached_at` and the deletion columns already say. Scanning will add its statuses
   (queued, ready…) when it returns.
4. **The bucket keeps scanning's name, `fairshare-receipts`.** The keys are `incoming/<id>` and
   `kept/<id>`, without an extension, since a bill can be a JPEG or a PDF.
5. **`MAX_RECEIPT_BYTES` (5 MB) is in `@fairshare/db`** for the CHECK. Contracts gets its own copy in
   B2, with a test keeping them equal.

## Verification

- **Database tests:** 120.
  - Migrations: 6 recorded, re-running them is a no-op, and `receipts` is in the table list.
  - Grants: `receipts` is SELECT, INSERT and UPDATE for the app; the read-only role covers 17
    tables.
  - Constraints: every stage of a bill's life is accepted (uploaded, a 5 MB photo, a named PDF,
    attached, deletion decided, file deleted). Each CHECK refuses its bad row. The unique key,
    the group foreign key, one expense per bill, never a settlement, and a missing bill are all
    refused.
  - Invariants: each of the three checks finds its case, and passes once it's fixed.
- **API:**
  - storage variables (all or none, a valid endpoint and bucket name);
  - the object store against SeaweedFS: exact type and length only, an expired URL refused,
    copy, idempotent delete, refused credentials reported by status, and CORS from the app's
    origin only;
  - the JPEG helper, including fuzzing.
- **Drift check:** `drizzle-kit generate` finds no changes.
- **`pnpm check`:** format, lint and typecheck clean, **1,298 tests**: core 448, contracts 290,
  web 181, db 120, api 594, api-client 65.
- **End-to-end:** `pnpm build`, then the full suite with 3 workers: **86 passed**.
- **Development database:** reset, migrated and seeded; `check-invariants` all zero.

## Next

B2, the API: starting an upload, serving and discarding a bill; attaching, replacing and removing
one on an expense; deleting bills when an expense is deleted or the group settles up; the sweep;
the CSP, rate limit, authorization matrix and API client.
