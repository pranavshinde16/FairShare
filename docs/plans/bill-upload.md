# Plan: attaching a bill to an expense

- **Status:** built, B1–B4 done 2026-12-01 (`docs/dev-log/bill-upload-b1-storage-database.md`,
  `bill-upload-b2-api.md`, `bill-upload-b3-web.md`, `bill-upload-b4-docs.md`). Next: you set up the
  R2 bucket and commit; then receipt scanning resumes (below).
- **Why now:** people want the shop's bill with the expense, so anyone in the group can check it.
  AI receipt scanning (`receipt-scanning.md`, R0–R6) is paused and stashed. It resumes after this
  ships, on top of what's built here (see "Resuming receipt scanning").

## What people get

- **Adding an expense:** "Attach bill" takes a photo with the camera, or picks a photo or a PDF.
  - The upload starts at once and shows progress, so Save doesn't wait for it.
  - A thumbnail (or a PDF icon with its name) appears, with a remove button.
  - A photo is resized on the phone to a JPEG of at most 1,600 pixels, which also drops its
    location data. A PDF is uploaded as it is.
- **Editing an expense:** add a bill, replace it, or remove it.
- **The expense page** has a "Bill" section for everyone active in the group. Tapping a photo opens
  it full screen; a PDF opens in a new tab.
- **The group's list** shows a paperclip on expenses with a bill.
- **The history** says when a bill was added, replaced or removed.
- **When a bill is gone,** the expense page says why: the expense was deleted, or the group settled
  up.
- **People outside the group,** and members who left, get "not found", as for the expense itself.

## Decisions

| #   | Decision                 | Choice                                                                                                                                                         |
| --- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | File types               | Photos (uploaded as JPEG made on the device) and PDFs                                                                                                          |
| 2   | Bills per expense        | One (a multi-page bill can be a PDF)                                                                                                                           |
| 3   | When it can change       | When the expense is created, and on edit: add, replace or remove                                                                                               |
| 4   | Size                     | At most 5 MB, photo or PDF                                                                                                                                     |
| 5   | Expense deleted          | Its bill is deleted from storage permanently, at once. Restoring the expense brings it back without the bill                                                   |
| 6   | Group settles up         | When a recorded payment leaves every balance in the group at zero, the bills of all the group's expenses up to then are deleted permanently. The expenses stay |
| 7   | Uploader deletes account | Their bills stay: they belong to the group's expenses. Uploads not attached to anything are deleted                                                            |
| 8   | Storage                  | Cloudflare R2 on staging and production, SeaweedFS (S3-compatible) locally and in CI                                                                           |
| 9   | Local database           | Dropped, recreated and reseeded once, because it has the stashed receipt-scanning migrations applied                                                           |

Notes on the decisions:

- **6, why only a recorded payment:** a payment that settles the group is the "settle up" moment.
  An expense that leaves balances at zero on its own (one paid only for the payer, say) mustn't
  delete the bill that was just attached to it.
- **6, scope:** only bills attached at that moment go. Expenses added afterwards keep theirs until
  the next full settle-up.
- **5 and 6:** deleting is permanent: the photo is gone from the bucket, not hidden.

## How it's built

The storage parts were written and tested for receipt scanning (stashed), so they're brought back
without the AI parts, with the same names. Reapplying the stash then mostly means keeping its
larger versions of these files.

### B1 — Storage and database — **done 2026-12-01**

> **As built:**
>
> - Two migrations: 0004 (the table, generated) and 0005 (grants, written by hand).
> - The columns are `attached_at` and `file_deleted_at` (a bill can be a PDF); there's no status
>   column.
> - Three nightly checks: a bill in another group, a deleted expense whose bill wasn't marked, and
>   a deletion not done within a day.

- **The bucket:** `lib/object-store.ts`, with S3 through `aws4fetch` and an in-memory store for
  tests. Its presigned PUT signs the type and exact length, so the bucket refuses anything else.
- **File checks:** `lib/jpeg.ts` checks a JPEG and strips any metadata left. A PDF must start with
  `%PDF-`.
- **Environment:** `STORAGE_ENDPOINT`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`,
  `STORAGE_SECRET_ACCESS_KEY` (all or none) and `STORAGE_REGION`. Without them, bills are off and
  the app hides "Attach bill".
- **Local services:** `docker-compose.yml` gains SeaweedFS 4.54 with a development bucket and CORS
  for the local app origins. CI starts it too.
- **Migration 0004:**
  - **A `receipts` table:** `id` (made on the device), `group_id`, `uploaded_by`, `content_type`
    (`image/jpeg` or `application/pdf`), `byte_length` (up to 5 MB), `file_name` (PDFs, shown on
    the page), `storage_key`, `created_at`, `attached_at`, `delete_requested_at`,
    `deleted_reason` (`expense_deleted`, `group_settled`, `replaced`, `removed`, `discarded`,
    `abandoned`) and `file_deleted_at`. CHECKs keep these consistent; grants without DELETE.
  - **On `transactions`:** `receipt_id` (unique, expenses only).
- **Nightly checks:** a bill attached to an expense in another group (I13), a deleted expense
  whose bill wasn't marked for deletion (I14), and a deletion decided over a day ago and not done
  (`unfinishedReceiptDeletions`).
- **Your local database** is reset once (decision 9).

### B2 — API — **done 2026-12-01**

> **As built:**
>
> - Deleting a group deletes its bills too (it must be settled first).
> - No `sandbox` CSP on PDFs (Chrome won't show a sandboxed PDF); they're served inline after a
>   signature check.
> - The expense carries a `receipt` summary rather than only `receiptId`.
> - Four new error codes: `RECEIPT_NOT_UPLOADED`, `RECEIPT_UNAVAILABLE`, `RECEIPT_FILE_INVALID` and
>   `STORAGE_UNAVAILABLE`.

- **Routes:**
  - `POST /groups/:groupId/receipts {id, contentType, byteLength, fileName?}` answers with a
    presigned PUT to `incoming/<id>`, good for 5 minutes;
  - `GET /receipts/:id/file` serves the bill: a photo without metadata; a PDF inline with its
    name (`Content-Disposition: inline`), under the app's own CSP, with no `sandbox`; always
    `Cache-Control: private`;
  - `DELETE /receipts/:id` discards an upload that was never attached;
  - `GET /features` says whether bills are on.
- **Creating an expense** takes `receiptId`. The bill must be the caller's, in this group, not
  attached, and present in the bucket with its declared type and length, and must check out as a
  JPEG or PDF.
  - Then it's copied to `kept/<id>` in the expense's transaction, with the receipt row locked.
  - The expense answers with a `receipt` summary: id, type, size, name, and whether and why it was
    deleted.
- **Editing** (`UpdateExpense.receiptId`): omitted keeps the bill, `null` removes it, and another
  ID replaces it. Each change is a new version, with an activity entry.
- **Deleting:** marking happens in the database transaction and the file goes after. When a bill
  is deleted (expense deleted, group settled, replaced, removed, discarded):
  1. its row gets `delete_requested_at` and the reason, in the same transaction, and from then on
     it's never served;
  2. after the commit, the file is deleted from the bucket and the row records `file_deleted_at`;
  3. a sweep retries any deletion that didn't finish. It also deletes uploads never attached
     within 24 hours (`abandoned`). It was built into the server process (every 10 minutes and at
     start) and moved to the nightly Maintenance job on 2026-12-09, because it kept the database
     awake (`docs/dev-log/idle-sleep-and-nightly-sweep.md`).

  So nothing is lost if the bucket or the process fails midway. There's no job queue (that comes
  back with receipt scanning).

- **Settling up:** after a payment is recorded, edited or restored, the same transaction checks the
  ledger. If every member's balance in every currency is zero, every bill attached to the group's
  expenses is marked deleted (`group_settled`).
- **Elsewhere:**
  - claiming a placeholder friend moves receipts with the expenses;
  - account deletion deletes the person's unattached uploads only;
  - the CSP allows uploads to the bucket's origin and `blob:` previews;
  - receipt creation is rate-limited per person (10 a minute);
  - the API client gains the new methods.
- **Tests:**
  - integration tests for every rule above, with the memory store;
  - one test through SeaweedFS with a real presigned upload;
  - the authorization matrix for every new route, unattached and attached;
  - the settle-up rule, including that an expense alone never triggers it.

### B3 — Web — **done 2026-12-01**

- **`prepare.ts`:** decode with the photo's orientation, scale with core's size rule (1,600
  px, wider for tall receipts), and encode as JPEG at 0.85. A photo too small, or one that can't be
  decoded (HEIC on some Android phones), gets a clear message.
- **`upload.ts`:** create, then PUT with progress, with a retry on a network error.
- **The expense form:**
  - "Attach bill" (`accept="image/*,application/pdf"`) with the thumbnail and its states:
    uploading, failed with retry, attached;
  - Save waits only for an upload still in progress;
  - the draft store remembers an uploaded bill if the form is closed and reopened.
- **The expense page:** a "Bill" section with a thumbnail and a full-screen viewer, or "Open PDF".
  A deleted bill shows why.
- **Elsewhere:**
  - the list's paperclip;
  - history wording ("added a bill", "changed the bill", "removed the bill");
  - error copy;
  - the privacy notice says what's stored, who sees it and when it's deleted.
- **Tests:**
  - unit tests for sizing, the upload state and the form;
  - end-to-end, desktop and phone, with SeaweedFS in the e2e server: attach a photo and save; the
    other member sees it; replace it with a PDF; remove it; delete the expense and the bill is
    gone; settle up and the bills are gone; axe and no CSP violations.

**As built** (`docs/dev-log/bill-upload-b3-web.md`):

- **`features/bills/`:** `prepare.ts` (photos and PDFs, not `prepare-image.ts`), `upload.ts`,
  `bill-state.ts` (the state without React), `use-bill.ts`, `bill-field.tsx` and
  `bill-section.tsx`.
- **The upload retries once by itself,** with a fresh URL, then offers Retry and Remove.
- **Reopening keeps a bill only after a refused save,** like the rest of the form. A form closed
  without saving drops its upload, which the server deletes a day later (`abandoned`). A bill the
  server refused (a `RECEIPT_*` or `STORAGE_UNAVAILABLE` error) isn't restored.
- **Removing or replacing an upload not yet saved deletes it at once** (`DELETE /receipts/:id`).
  Removing a saved bill deletes nothing until the edit is saved.
- **The e2e server has its own bucket** (`fairshare-e2e`), and CI's e2e job starts SeaweedFS.
- **Still to check by hand,** on staging: a real Android phone and iPhone (camera and gallery
  through the file input, iOS's HEIC conversion), and a PDF opening in Chrome and Safari.

### B4 — Docs and release — **done 2026-12-01**

> **As built** (`docs/dev-log/bill-upload-b4-docs.md`):
>
> - `docs/operations.md` section 1 lists all seven nightly counts (I13 and I14 added, and
>   `unfinishedReceiptDeletions`) and what to do for each; section 8 is the R2 runbook (a bucket and
>   a token of its own, the exact CORS rule, the `incoming/` lifecycle rule, `STORAGE_REGION=auto`,
>   checking it's on, the sweep, and failing deletions).
> - `docs/deploy-staging.md` gains the variables and a post-deploy checklist for real phones,
>   HEIC and PDFs.
> - The sweep's single-replica assumption is written down in all three documents.

- **`ARCHITECTURE.md`:** a "Bills" section, the CSP and rate-limit tables, and the nightly check.
- **`docs/operations.md`:** R2 setup (bucket, CORS for `APP_URL`, an API token, a lifecycle rule
  on `incoming/` as a backstop), the Railway variables, and what to check when deletions fail.
- **`docs/deploy-staging.md`:** the new variables.
- **A dev log per phase** in `docs/dev-log/`.
- **Yours before deploying:** create the R2 bucket and set the four `STORAGE_*` variables in
  Railway.

Each phase ends with `pnpm check` and the relevant e2e passing, a dev log, and a halt. Nothing is
committed or pushed; you commit when it's all done.

## Resuming receipt scanning

The scanning work is in `git stash` (`stash@{0}` and an identical `stash@{1}`), and its R6 state is
in `/home/pranav/SplitWise/archive/receipt-eval/NOTES.md`. After this feature is committed:

1. `git stash pop`. Conflicts are expected in the files both touch: the receipts schema, object
   store, transactions service, contracts, env, docker-compose, CSP, API client and the docs.
   Resolve each by keeping both: scanning's columns and routes on top of this feature's.
2. **Migrations:** delete the stash's 0004–0006 and generate one migration from the merged schema
   on top of this feature's 0004. It adds scanning's columns and statuses, and pg-boss.
3. **pg-boss:** its photo-deletion job replaces this feature's in-process sweep. Both use the same
   "mark, then delete after commit" rule.
4. **Decisions to reconcile:**
   - scanning's 24-hour purge of unattached photos matches this feature's `abandoned` rule;
   - scanning kept attached photos 30 days after an expense was deleted, but this feature deletes
     them at once (decision 5), and that wins;
   - scanning's account-deletion rule (delete every photo the person uploaded) conflicts with
     decision 7 and must be settled then.
