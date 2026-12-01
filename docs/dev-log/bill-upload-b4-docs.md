# Bill upload B4: docs and release

- **Date:** 2026-12-01
- **Status:** Done. The bill feature is documented end to end: how it works, how to set up the
  bucket, what the nightly check reports about it, and what to try on staging after deploying. No
  code changed in this phase.
- **Plan reference:** `docs/plans/bill-upload.md`, B4, plus the five additions asked for with it.

## What changed

### `ARCHITECTURE.md`

- **A new "Bills" section** (after Expenses):
  - storage and the `STORAGE_*` switch;
  - preparing on the device (`prepare.ts`);
  - uploading with a presigned PUT, the replay and the rate limit;
  - attaching with the expense, with each refusal and its code;
  - the `receipt` summary on transactions;
  - serving through the API, and why PDFs get no `sandbox` CSP;
  - two-step permanent deletion, with a table of every `deleted_reason`;
  - the in-process sweep and the `incoming/` lifecycle backstop;
  - claims, and the web app.

  It uses the as-built names throughout: `attached_at`, `file_deleted_at`, "changed the bill".

- **The security headers:** `connect-src` includes the bucket's origin when bills are on, and
  `img-src` includes `blob:`.
- **The rate-limit table:** starting a bill upload, 10 a minute per user.
- **Account deletion:** attached bills stay; unattached uploads are discarded.
- **Deployment:** one replica, now also because of the bill sweep; the bills bucket isn't backed
  up, by design.
- **Database:** migrations 0004 (generated) and 0005 (grants); no DELETE on `receipts`; the e2e
  bucket.
- **Financial invariants:** I13 (an expense's bill is from its group) and I14 (a deleted expense's
  bill is marked), and the nightly job's list with `unfinishedReceiptDeletions`.
- **Version decisions:** aws4fetch 1.0.20, and SeaweedFS 4.54 as the local stand-in for R2.

### `docs/operations.md`

- **The overview** names the bill sweep and where it runs.
- **Section 1 (the nightly check):**
  - a table of all seven counts: what each finds and its invariant;
  - the sample line as the script prints it now, with `checkedAt` and the three bill counts;
  - what to do when each count isn't zero. `unfinishedReceiptDeletions` means the sweep is
    failing: check the bucket's credentials and the server logs.
- **A new section 8, "Bills on Cloudflare R2"** (Other settings is now 9):
  1. a bucket of its own (`fairshare-receipts`), private, not shared with backups;
  2. an API token scoped to that bucket only (Object Read & Write), separate from the backups
     token;
  3. the exact CORS policy: origin `APP_URL`, method `PUT`, header `Content-Type`, and nothing
     for downloads, which go through the API;
  4. a 1-day lifecycle rule on `incoming/`, and never one on `kept/`;
  5. the four `STORAGE_*` variables plus `STORAGE_REGION=auto`.

  It continues with:
  - **checking it's on:** the deploy log's `"bills":true`, `GET /api/v1/features` →
    `"receipts":true`, and a bill in the app and the bucket;
  - **the sweep:** two-step deletion, and the single-replica assumption;
  - **when deletions fail:** the log lines to look for, the token, the variables, R2's status,
    bills switched off, the query for what's pending, and what not to touch by hand;
  - failing uploads (usually CORS), rotating the token, and why the bucket isn't backed up.

### `docs/deploy-staging.md`

- R2 in the list of services.
- The replicas row's reason includes the bill sweep.
- The optional `STORAGE_*` block in Railway's variables.
- The deploy log's `"bills":true`.
- With a custom domain, `APP_URL` goes into the bucket's CORS policy too.
- **A new post-deploy checklist,** "After a deploy that changes bills":
  - `GET /features`;
  - Android camera, gallery and PDF;
  - iPhone camera (HEIC), Photo Library and Files;
  - HEIC refused clearly on a computer;
  - **Open PDF** in Chrome and Safari;
  - the other member's view;
  - no GPS in a served photo;
  - no CSP errors;
  - the object leaving the bucket when its expense is deleted.

### Elsewhere

- **`docs/plans/bill-upload.md`:**
  - the status (built);
  - B4's "As built" notes;
  - stale names in the B1–B3 text: `uploaded_at` → `attached_at`, `image_deleted_at` →
    `file_deleted_at`, the PDF route without `sandbox`, `prepare-image.ts` → `prepare.ts`, and
    "replaced the bill" → "changed the bill";
  - B1's nightly checks listed as built (I13, I14, `unfinishedReceiptDeletions`).
- **`.env.example`:** the bills comment points at section 8.
- **`docs/dev-log/README.md`:** the B4 row.

## Decisions

1. **I13 and I14 keep the numbers the code already gives them** (`packages/db/src/invariants.ts`).
   `unfinishedReceiptDeletions` has no number: it's an operational lag, not something the data
   model forbids.
2. **The CORS policy allows only `PUT` and `Content-Type`.** The presigned PUT signs `content-type`
   and `content-length`. A browser can't set `Content-Length`, so the only header it sends that
   needs allowing is `Content-Type`. Bills are read through the API, so `GET` isn't allowed.
3. **R2's location hint is Asia-Pacific,** next to Railway and Neon in Singapore. The code doesn't
   depend on it (`STORAGE_REGION=auto`).
4. **The phone checklist asks whether HEIC works, not how.** It doesn't assume iOS converts HEIC
   to JPEG for the file input: Safari may decode HEIC itself. Either way it must work, and a
   refusal on an iPhone is a bug.

## Verification

- **`pnpm check`:** format (Prettier also covers the Markdown), lint and typecheck clean, **1,805
  tests**: core 455, contracts 296, web 216, db 120, api 649, api-client 69. Unchanged from B3, as
  no code changed. The e2e suite wasn't rerun, for the same reason; B3's run was 90 of 90.
- **Every name the documents use was checked against the code:** the environment variables and
  `STORAGE_REGION`'s default (empty counts as unset); the invariant names and the check's output
  line; the sweep's log lines; `features` and its `receipts` field; the routes, error codes and
  `deleted_reason` values; and the 0005 grants.
- **No stale bill names** remain outside the dev logs' own "not X" notes and the paused
  receipt-scanning plan, which keeps its own design until it resumes.

## Next

The feature is complete in the repository. Yours:

1. Set up R2 (`docs/operations.md`, section 8): the bucket, the token, CORS, the lifecycle rule,
   and the five variables in Railway.
2. Commit and push.
3. After the deploy, run the checklist in `docs/deploy-staging.md` ("After a deploy that changes
   bills").

Then receipt scanning resumes from the stash (`docs/plans/bill-upload.md`, "Resuming receipt
scanning").
