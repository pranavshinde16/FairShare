# Bill upload B3: the web app

- **Date:** 2026-12-01
- **Status:** Done. People can attach a photo or PDF of the bill when adding an expense, and
  replace or remove it when editing. Everyone in the group sees it on the expense. When the server
  has no bucket, the field isn't offered and everything else works as before.
- **Plan reference:** `docs/plans/bill-upload.md`, B3.

## What was built

### Preparing and uploading (`apps/web/src/features/bills/`)

- **`prepare.ts`:**
  - **A photo:**
    1. decoded with its orientation (`createImageBitmap`, `imageOrientation: 'from-image'`);
    2. sized by core's `receiptPhotoSize` (restored from the scanning stash): a 1,600 px long side,
       wider for tall receipts, refused under 600 px;
    3. drawn on a canvas and saved as a JPEG at 0.85. This drops its location and other metadata.
       The server strips any left as well.

    Any image the browser can read works (PNG screenshots, WebP).

  - **A PDF** goes as it is, with its name cleaned (no folders or control characters, at most 120
    characters).
  - **Refused, with a reason:** anything over 5 MB, an empty PDF, a file that's neither a photo nor
    a PDF, and a photo the browser can't decode ("Share it as a JPEG, or attach a screenshot of
    it", for HEIC outside Safari).
- **`upload.ts`:**
  1. `POST /groups/:id/receipts` with the device's UUIDv7;
  2. a PUT to the presigned URL through XHR, for progress. The browser sets `Content-Length`
     itself.

  A failed PUT is tried once more, with a fresh URL from the server's replay. The server's own
  refusals and cancels aren't retried.

- **`bill-state.ts`:** the bill without React. Its states are none, saved, uploading, failed and
  ready. It also decides what a save sends:

  | Form | Bill                | The save sends    |
  | ---- | ------------------- | ----------------- |
  | Any  | uploaded            | `receiptId: <id>` |
  | New  | none                | nothing           |
  | Edit | the saved one, kept | nothing           |
  | Edit | removed             | `receiptId: null` |
  | Any  | uploading or failed | Save is off       |

  News of an upload that's been replaced or removed is ignored.

- **`use-bill.ts`:** the hook behind the form.
  - **Removing or replacing** an upload that isn't saved yet stops it and deletes it on the server
    (`DELETE /receipts/:id`). Removing a saved bill deletes nothing until the edit is saved.
  - **Closing the form** stops an upload in progress.
  - **`featuresQuery`** (`GET /features`, kept 30 minutes) says whether bills are on.

### Screens

- **The expense form:** a "Bill" section after Notes.
  - It shows "Attach bill" (a photo or a PDF, up to 5 MB), then the bill's card: thumbnail or PDF
    icon, name, size and state.
  - While uploading: a progress bar (`role="progressbar"`) and Cancel. If it fails: the reason,
    Retry and Remove. Once uploaded: Replace and Remove.
  - A saved bill that was deleted says why, and offers a new one.
  - Save waits for an upload and says so ("Wait for the bill to finish uploading.").
  - "Bill uploaded" and a failure are announced to screen readers.
  - Offline, attaching is off.
  - With bills off on the server, the field is hidden on new expenses. A saved bill can still be
    removed.
- **A refused save:** the optimistic create reopens with its uploaded bill, from an in-memory list
  of this device's uploads. A bill the server refused (`RECEIPT_*`, `STORAGE_UNAVAILABLE`) is left
  out, with the error saying to attach it again.
- **The expense page:** a "Bill" section after Notes.
  - A photo shows as a thumbnail that opens full screen in the app's Dialog, with "Open in a new
    tab".
  - A PDF shows its name and size, with "Open PDF" (a new tab, `noopener noreferrer`).
  - A deleted bill says why ("This bill was deleted with the expense." / "… when everyone settled
    up.").
  - A photo that fails to load says so.
- **The expense list:** a paperclip after "who paid" on expenses with a bill, read out as "has a
  bill".
- **History:** "added a bill", "changed the bill" and "removed the bill", built in B2, are now
  tested.
- **The privacy notice:**
  - a new "Bills" section: what's stored, the photo re-saved without its location, who can open a
    bill, and each rule that deletes one;
  - Cloudflare R2 among the providers;
  - bills under account deletion;
  - the date moved to 1 December 2026.

### Test setup

- **`e2e/scripts/start-server.ts`** creates a bucket of its own on the local SeaweedFS
  (`fairshare-e2e`) and passes `STORAGE_*` to the server. The container already allows uploads
  from port 3100. `aws4fetch` is a dev dependency of the e2e package.
- **CI:** the e2e job starts SeaweedFS as the check job does.

## Decisions and deviations

1. **`prepare.ts` handles PDFs too,** so it's not called `prepare-image.ts`.
2. **Reopening keeps a bill only after a refused save.** The plan said the draft store would
   remember an uploaded bill whenever the form is closed and reopened. But the draft store only
   holds refused saves: a form closed without saving loses everything, its bill included. The
   upload stays on the server unattached and is deleted after a day (`abandoned`). The form doesn't
   delete it on close, because a refused save's draft may still need it.
3. **The form's bill status exists only while there's an upload.** An always-present empty live
   region gave the form two `status` roles, which broke the splits e2e test's lookup of the split's
   status.
4. **The progress bar sets its width with React's `style`,** the first use in the app. The CSP
   (`style-src 'self'`) blocks `<style>` elements and style attributes in markup. React sets styles
   through the DOM, which the CSP allows. The e2e runs confirm it: no CSP violations.
5. **Settled bills read "deleted when everyone settled up",** in the app's words rather than "the
   group settled".

## Verification

- **Unit and component tests** (web, 35 new):
  - **The bill state:** every transition, stale news ignored, what a create and an edit send, why
    Save waits, labels and sizes.
  - **Uploading:** the request, the PUT to the given URL, a PDF's name, one retry with a fresh URL
    then giving up, no retry on the server's refusal or a cancel, and stopping when no URL is
    given.
  - **Preparing:** a PDF as it is, recognised by its name, within 5 MB and not empty. A photo is
    decoded upright, scaled to 1200×1600 from 3000×4000, saved as JPEG, and its decoder closed. A
    screenshot is accepted. Refused: a too-small photo, one over 5 MB once saved again, and an
    undecodable HEIC. The `<canvas>` fallback works, including when encoding fails. Names are
    cleaned.
  - **The form with a bill:**
    - new expenses: Save waits during an upload with progress shown, then sends the bill; none
      sends nothing; retry reuses the same ID; remove deletes the upload; replacing deletes the
      first upload; a refused file is explained; the field is hidden when bills are off;
    - edits: keep (left out), remove (`null`, nothing deleted before saving), replace, a deleted
      bill's reason, and remove still works when bills are off.
  - **History wording:** a bill added, replaced and removed, and an entry from before bills.
- **End-to-end** (`bills.spec.ts`, desktop and Pixel 7, through SeaweedFS):
  - **Asha:** adds an expense with a photo of the bill and sees the paperclip.
  - **Bilal, in his own browser:** sees the photo on the expense, opens it full screen, and gets it
    from the API as `image/jpeg`.
  - **Replacing and removing:** Asha replaces the photo with a PDF ("Bill replaced"); the PDF is
    served as `application/pdf` and the old photo answers 404. She removes it ("Bill removed"),
    and the PDF answers 404.
  - **Deleting:** a deleted expense's bill says "deleted with the expense" and answers 404. A
    payment that settles everyone deletes the other bill, and its page says so.
  - **Accessibility:** axe finds nothing on the form with a bill or on the expense with one.
  - **Console:** no errors and no CSP violations, in either browser.
- **`pnpm check`:** format, lint and typecheck clean, **1,805 tests**: core 455, contracts 296, web
  216, db 120, api 649, api-client 69 (coverage thresholds met).
- **End-to-end, the full suite:** `pnpm build`, then 3 workers: **90 passed** (86 before, plus 4
  for bills).
  - **The first full run** failed the splits test on the extra `status` (decision 3), which is now
    fixed.
  - **The second run** failed the activity test's last check ("New" cleared after going back) in
    both layouts. That run took 2.1 minutes against the usual 1.3, so the machine was under load.
    The test passed 12 of 12 alone (`--repeat-each=3`) and in the next full run. It touches nothing
    from this phase, but it may be timing-sensitive under load, worth watching in CI.

## Not checked here

- **Real phones:** camera and gallery through the file input on Android and iPhone, and iOS
  turning HEIC into JPEG for `accept="image/*"`. The `camera=()` Permissions-Policy governs
  `getUserMedia`, not the file input, but it should be confirmed on a device.
- **A PDF opening in a browser tab:** headless Chromium downloads PDFs rather than showing them.
  Open one in Chrome and Safari on staging.

## Next

B4, docs and release:

- `ARCHITECTURE.md`: a Bills section, the CSP and rate-limit tables, and the nightly checks;
- `docs/operations.md`: the R2 bucket, CORS for `APP_URL`, an API token, and the lifecycle rule on
  `incoming/`;
- the staging variables in `docs/deploy-staging.md`;
- a dev log.

Then you create the R2 bucket, set the four `STORAGE_*` variables in Railway, and commit.
