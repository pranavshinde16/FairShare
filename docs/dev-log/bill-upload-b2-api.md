# Bill upload B2: the API

- **Date:** 2026-12-01
- **Status:** Done. The server takes bills, attaches them to expenses, shows them to the group, and
  deletes them by every rule in the plan. The web app doesn't offer it yet (B3). With no bucket
  configured, bills are off and everything else works as before.
- **Plan reference:** `docs/plans/bill-upload.md`, B2.

## What was built

### Routes

| Route                                   | Who                                                          | Answers                                                                             |
| --------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `GET /api/v1/features`                  | anyone signed in                                             | `{receipts, typedAi}`: whether bills (and typed entry's AI) are on                  |
| `POST /api/v1/groups/:groupId/receipts` | an active member                                             | 201 with the bill and a presigned PUT (5 minutes); 200 on a replay                  |
| `GET /api/v1/receipts/:id/file`         | its uploader until attached; then anyone active in the group | The photo without metadata, or the PDF inline with its name; `private, max-age=300` |
| `DELETE /api/v1/receipts/:id`           | its uploader                                                 | 204; 409 `RECEIPT_UNAVAILABLE` if attached                                          |

- **Everyone else gets 404.** A deleted bill is 404 too, with "This bill was deleted."
- **Starting an upload** takes `{id, contentType, byteLength, fileName?}`:
  - JPEG or PDF, up to 5 MB, and a name for PDFs only;
  - the device's ID makes a retry a replay, with a fresh URL until the bill is attached; the same
    ID with another body or person is `ID_CONFLICT`;
  - 10 a minute per person (`RATE_LIMITED`, with `Retry-After`);
  - without a bucket, `STORAGE_UNAVAILABLE` (503).

### Expenses

- **Create** takes `receiptId`. The bill must be:
  - the caller's, uploaded in this group, not attached and not deleted (else 409
    `RECEIPT_UNAVAILABLE`);
  - in the bucket with the declared size and type (else 409 `RECEIPT_NOT_UPLOADED`);
  - a real JPEG (frame header) or PDF (`%PDF-` signature) (else 422 `RECEIPT_FILE_INVALID`).

  It's then copied to `kept/<id>` in the expense's transaction, with its row locked, and the
  incoming copy is deleted after the commit.

- **Edit** (`UpdateExpense.receiptId`): left out keeps the bill, `null` removes it, and another
  bill's ID attaches or replaces. Each change is a new version, and the history records it.
- **Every transaction** carries `receipt`: `{id, contentType, byteLength, fileName, deletedReason}`
  or null. A deleted bill stays on its expense, so the page can say why it's gone.
- **The activity snapshot** of an expense gains `receiptId` (core, contracts). The history's
  wording ("added a bill", "changed the bill", "removed the bill") is already in the web app,
  because its types required it.

### When a bill is deleted (`modules/receipts/bills.ts`)

| When                                                           | Reason            |
| -------------------------------------------------------------- | ----------------- |
| Its expense is deleted (restoring doesn't bring it back)       | `expense_deleted` |
| A payment recorded, edited or restored settles the group       | `group_settled`   |
| The group is deleted (it has to be settled first)              | `group_settled`   |
| Another bill replaces it on its expense                        | `replaced`        |
| It's removed from its expense                                  | `removed`         |
| Its uploader discards it, or deletes their account, unattached | `discarded`       |
| It's never attached within 24 hours                            | `abandoned`       |

- **Two steps:**
  1. The row is marked in the deciding transaction, and from then on it's never served.
  2. After the commit, the file is deleted from the bucket and the row records `file_deleted_at`.
- **The sweep** (`startBillSweep`) runs at start and every 10 minutes in the server process. It
  finishes deletions that failed and marks abandoned uploads.
- **If a write fails** after a bill was copied to `kept/`, the copy is deleted again.

### Elsewhere

- **Claiming a placeholder friend** moves the friendship's bills with its expenses.
- **Account deletion** keeps the person's bills on expenses (the group's record) and deletes their
  unattached uploads.
- **The CSP** allows uploads to the bucket's origin (`connect-src`) and `blob:` previews
  (`img-src`).
- **`main.ts`** builds the bucket from `STORAGE_*`, starts the sweep, and stops it on SIGTERM.
- **The API client** has `features`, `createReceipt`, `receiptFileUrl` and `discardReceipt`.
- **The web app:** copy for the four new error codes; the new-expense dialog never sends
  `receiptId: null` on a create.

## Decisions and deviations

1. **Deleting a group deletes its bills.** The plan didn't say. A group must be settled to be
   deleted, so its bills go as on settling up (`group_settled`), and its unattached uploads as
   `discarded`.
2. **No `Content-Security-Policy: sandbox` on PDFs.** The security-headers middleware overwrites
   any per-response CSP, and Chrome refuses to show a PDF in a sandboxed document. A PDF is served
   inline from our own origin, after its signature was checked, with `nosniff` and the app's CSP.
3. **The rate limit answers `RATE_LIMITED`,** the general code, rather than an AI one.
4. **The expense carries a `receipt` summary, not just `receiptId`,** so the page can show a
   PDF's name and why a bill is gone without another request. Receipt scanning used `receiptId`,
   which is reconciled when the stash is reapplied.
5. **Who may change a bill:** anyone who may edit the expense. A new bill must be the editor's own
   upload.
6. **The incoming copy is deleted right after attaching, on a best-effort basis.** If that fails,
   the bucket's lifecycle rule on `incoming/` (B4) is the backstop. A failed spare copy in
   `kept/` is logged.

## Verification

- **Bills, end to end** (`bills.test.ts`, 23 tests, a memory bucket):
  - **Features and checks:** on with a bucket; the 5 MB limit is the same in the database and the
    contracts; JPEG and PDF are told apart by their bytes.
  - **Uploads:** created, replayed, `ID_CONFLICT` for another body or person, and members only.
  - **Attaching:**
    - kept with the expense; the group sees it with its metadata stripped (no Exif, no city);
      outsiders get 404;
    - a replay is the same expense; the bill can't be attached twice or discarded;
    - a PDF is served inline with its name;
    - refused when not uploaded, the wrong size, the wrong type, not a JPEG, someone else's,
      another group's or unknown;
    - a fixed upload then attaches.
  - **Edits:** add, keep (left out or the same ID: no new version), replace (the old file
    deleted), remove; the history shows each change. A refused edit leaves nothing in `kept/` and
    the bill still attachable.
  - **Deleting an expense:** the bill is gone (404 "This bill was deleted."); a restore brings the
    expense back with `deletedReason: expense_deleted`.
  - **Settling up:**
    - a part payment keeps the bills; the payment that settles everyone deletes both;
    - the expenses keep their summaries; a later expense keeps its bill;
    - an expense that leaves balances at zero by itself deletes nothing;
    - an edited payment, and a restored one, settle too.

    With the rule turned off, the two settling tests fail.

  - **Discarding:** uploader only, at once, idempotent; the bill can't be attached afterwards.
  - **The sweep:** an upload over a day old is abandoned; a deletion the bucket refused once is
    logged, left marked, and finished by the next sweep; a second sweep finds nothing. The timer
    sweeps at start and stops cleanly.
  - **Accounts, groups and claims:** account deletion deletes only unattached uploads; deleting a
    group deletes its bills; a claim moves the friendship's bills.
  - **Nightly checks:** all seven at 0 afterwards.
  - **Without a bucket:** `features` says off, and starting or attaching a bill answers 503.
- **Through SeaweedFS** (`bills.s3.test.ts`): a real presigned PUT, then attach, serve, and delete
  with the expense.
- **Authorization matrix:** every new route against signed out, outsider, former member, member and
  owner, unattached and attached. 215 cases pass, and every route has a row.
- **Rate limit:** 10 a minute per person, pinned; a test limiter answers 429 with `Retry-After`,
  for each person separately.
- **CSP:** the bucket's origin in `connect-src` once configured, and `blob:` in `img-src`.
- **Core:** a bill added, replaced or removed is a change in `diffSnapshots`; an entry from before
  bills reads as having none.
- **Contracts:** the request rules (types, sizes, names for PDFs only, no paths in names), the
  expense summary, and edits that keep, remove or replace.
- **`pnpm check`:** format, lint and typecheck clean, **1,765 tests**: core 450, contracts 296,
  web 181, db 120, api 649, api-client 69 (100% coverage).
- **End-to-end:** `pnpm build`, then the full suite with 3 workers: **86 passed**.
- **The built server** with storage on: starts (`bills: true`), answers health, and stops on SIGTERM
  in about 100 ms, exit 0.

## Next

B3, the web app:

- "Attach bill" in the expense form: a photo made into a JPEG on the device, or a PDF, uploaded at
  once with progress;
- add, replace or remove on edit;
- the Bill section on the expense page, with a full-screen photo or "Open PDF";
- the paperclip in lists;
- the privacy notice;
- end-to-end tests with SeaweedFS.
