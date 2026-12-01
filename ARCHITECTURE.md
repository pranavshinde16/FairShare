# FairShare architecture

FairShare is a shared IOU ledger: log an expense, see who owes whom, settle up. This document holds
the rules that keep the codebase and the money correct. Read it before changing package boundaries
or anything that touches amounts.

## Principles

- **Store facts, derive balances.** The source of truth is transactions, their payers and their
  shares. Balances, simplified debts and friend totals are computed on read and never stored, so
  edits, deletes and restores can't make balances drift.
- **Settlements are transactions.** A settlement is one payer and one share, so there is one ledger
  and one edit/delete/restore path.
- **A friendship is a two-person group** (`kind = 'direct'`). No parallel code path.
- **Money is integers.** Amounts are safe-integer `number`s in minor units (paise), capped at
  `MAX_AMOUNT_MINOR` (10¹⁰). `BigInt` is used only inside allocation math. Floats never touch money.
- **AI only drafts input.** It never writes to the ledger; the user always saves through the normal
  form.
- **Boring stack.** One TypeScript monorepo, one API process, PostgreSQL. No microservices.

## Layout

```text
apps/web            React SPA (Vite, TanStack Router and Query, Tailwind). The API serves its build.
apps/api            Hono REST API: routes → service → repo per module.
packages/core       Pure domain logic. Zero dependencies.
packages/contracts  zod request/response schemas shared by every client and the API.
packages/db         Drizzle schema, SQL migrations, ledger view, seed.
packages/api-client Typed fetch wrapper built on contracts.
packages/config     Shared tsconfig presets and the ESLint config.
e2e                 Playwright tests against the production build.
```

Workspace packages export their TypeScript source directly (no per-package build step). Vite
compiles them for the web app and tsup bundles them into the API build.

## Dependency rules

These are enforced by `no-restricted-imports` in [packages/config/eslint.js](packages/config/eslint.js),
so a violation fails `pnpm lint` and CI.

| Package                 | May depend on                                              | Must not contain                                                      |
| ----------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `packages/core`         | nothing                                                    | I/O, zod, Drizzle, React, `Date.now()`, `new Date()`, `Math.random()` |
| `packages/contracts`    | `zod`, `@fairshare/core` (types)                           | Business rules beyond input shape (sums are core's job)               |
| `packages/db`           | `drizzle-orm`, `pg` (seed and tests also: core, contracts) | Feature queries (they live in each API module's `repo.ts`)            |
| `packages/api-client`   | `@fairshare/contracts`                                     | React hooks, database access                                          |
| `apps/web`              | api-client, contracts, core, Better Auth's browser client  | Server code: `@fairshare/db`, `pg`, `drizzle-orm`, `hono`             |
| `apps/api` `routes.ts`  | contracts, its service                                     | Business logic, SQL                                                   |
| `apps/api` `service.ts` | core, repos, activity helper                               | HTTP concerns                                                         |
| `apps/api` `repo.ts`    | db                                                         | Policy decisions, calculations                                        |
| `apps/api` `modules/ai` | core, contracts, its repo, the groups repo                 | The transactions module or tables (it only drafts)                    |

`packages/core` also compiles with no Node or DOM types, so `console`, `fetch` and `fs` are
unavailable to it by construction. Time and seeds are passed in as arguments.

## Errors

- **`DomainError`** (core): invalid input the user can fix, with a stable `code` such as
  `SPLIT_SUM_MISMATCH`. The API maps codes to HTTP statuses; the UI maps them to friendly copy.
- **`InvariantViolation`** (core): a broken internal guarantee. Always a bug: log it, alert on it,
  and show the user a generic error.

## API contracts

`packages/contracts` is the single definition of every request, response and error code.

- **Requests are strict** (unknown keys rejected). **Responses are lenient** (unknown keys dropped),
  so a tab running the previous build survives a deploy that adds a field. The value types mirrored
  from core (`Line`, `SplitInput`) are strict in both directions.
- **zod checks shape and per-field ranges; core checks rules** (sums, duplicates, settlement
  parties), so each rule has one error code.
- **Every error code has one HTTP status**, in `ERROR_HTTP_STATUS`. Core's `DomainErrorCode`s must
  all appear there; a type test fails the build otherwise.
- **Concurrency:** mutations of an existing transaction send `If-Match: "<version>"`
  (`formatIfMatch` / `parseIfMatch`). A stale version gets 409 `VERSION_CONFLICT` with
  `details.currentVersion`; a missing header gets 428 `IF_MATCH_REQUIRED`.
- The LLM's structured-output schema is generated from zod and committed under
  `packages/contracts/schemas/`, so changes to it are reviewed like code.

## API server

Every request passes through the same middleware, in this order (`apps/api/src/app.ts`):

1. **Request ID.** Taken from `X-Request-Id` when well formed, otherwise generated. It is echoed in
   the response header, bound to every log line and included in every error body.
2. **Request log.** One JSON line per request: method, path, status, duration. The query string is
   never logged, invite tokens in paths are replaced with `[token]`, and pino redacts `email`,
   `otp`, `token`, `cookie` and `authorization` wherever they appear in a logged object.
3. **Security headers** (`http/security.ts`). A strict CSP: scripts, styles, workers and the
   manifest from our own origin only, no inline script or style element, no `eval`, no frames
   either way, connections only to ourselves, Sentry and (when bills are on) the bills bucket's
   origin, for uploads. Images from ourselves, Google's profile pictures and `blob:` (a photo's
   preview before upload). HSTS for a year with subdomains,
   `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a Permissions-Policy
   turning off camera, microphone, location, payment, USB, serial and Bluetooth. No CORS headers:
   the web app is same-origin. The end-to-end tests fail on any CSP violation.
4. **Compression** of the web build's responses (gzip; scripts shrink to about a third). API
   responses are never compressed, so nothing private is compressed next to something a request
   put there (BREACH).
5. **Body-size cap** on `/api/*`: 64 KB, else 413 `PAYLOAD_TOO_LARGE`.
6. **Routes,** each group with its rate limit (see "Rate limits"):
   - `/api/health`: 200, or 503 when the database is down (the reason is logged).
   - `/api/auth/*`: Better Auth (see "Sign-in and sessions").
   - `/api/v1`: first `protectMutations` (below), then the public `GET /sign-in-options` and
     `GET /invites/:token`, then `requireUser`, then every other route. An unknown `/api/v1` path without a session is
     therefore 401, not 404, so route names can't be probed anonymously.
7. **Web app** (when `WEB_DIST_DIR` is set): static files, with `/assets/*` (content-hashed) cached
   for a year and everything else revalidated. A browser page load on any other non-API path gets
   `index.html`, for the client-side router. Missing files and API paths get the JSON 404.

**Errors** become responses in one place (`http/error-handler.ts`), always as the contracts
`ErrorEnvelope` with the request ID:

| Thrown                             | Response                                                         |
| ---------------------------------- | ---------------------------------------------------------------- |
| `AppError(code, message, details)` | The code's status from `ERROR_HTTP_STATUS`                       |
| core's `DomainError`               | 422 with its code and details                                    |
| a zod error (from `validate()`)    | 400 `VALIDATION_FAILED`, with `details.issues[]`                 |
| malformed JSON                     | 400 `VALIDATION_FAILED`                                          |
| anything else                      | 500 `INTERNAL` with a generic message; logged and sent to Sentry |

Routes validate input with `validate(target, schema)` (`http/validate.ts`), which wraps
`@hono/zod-validator`.

**CSRF** (`http/guards.ts`, `protectMutations`): on `/api/v1`, any method other than GET, HEAD and
OPTIONS must carry `Origin: <APP_URL>` (403 `ORIGIN_NOT_ALLOWED` otherwise), and a body with a
Content-Type must be JSON (400 `VALIDATION_FAILED`), which an HTML form on another site can't
send. Session cookies are also `SameSite=Lax`. Better Auth applies its own origin checks to
`/api/auth/*`.

**Error tracking** (Sentry, both apps) is on only when a DSN is configured. Sentry 11 collects
cookies, headers, bodies, query strings, stack-frame variables and query parameters by default;
every one of those is switched off, since stack traces are all we need. The browser SDK is a
separate chunk, loaded only when configured.

## Sign-in and sessions

- **Better Auth 1.7** (`modules/auth/auth.ts`), mounted at `/api/auth/*`: email codes and Google.
  The rest of the API sees it only through `AuthGateway` (`handler`, `getSession`,
  `signInOptions`), so tests can use a fake.
- **Email codes:** 6 digits, valid 5 minutes, 3 tries, then locked; stored hashed. Limits: 3 codes
  per email address per 10 minutes (ours, `TOO_MANY_CODES`), plus Better Auth's per-IP limits in
  production (3 a minute per path). The client IP comes from `CLIENT_IP_HEADERS`
  (Railway: `x-real-ip`). Codes are sent inside the request with one retry. Better Auth reports
  success whatever the outcome, so a failed send is logged and sent to Sentry.
- **Sessions:** a server-side row (`auth_session`) and an httpOnly, `SameSite=Lax`, `Path=/`
  cookie named `fairshare.session_token`. Over https it is `Secure`, with the `__Secure-` prefix.
  Better Auth can't use the `__Host-` prefix, but the attributes are the same: no `Domain`,
  `Path=/`, `Secure`. 30 days, rolling: a session used at least once a day is extended, and
  `requireUser` passes the refreshed cookie on. Sign-out deletes the row.
- **Domain users** (C8): Better Auth owns `auth_*`. Each signed-in person also has a `users` row
  (UUIDv7), created on first sign-in. The name comes from Google, or else the email
  ("asha.kapoor@…" → "Asha Kapoor"); the default currency comes from the browser's region
  (`Accept-Language`), else INR. Better Auth's `user.create.after` hook runs after its own
  transaction and can fail on its own, so `requireUser` also ensures the row (idempotent,
  `ON CONFLICT DO NOTHING`), and caches the auth-user → domain-user link in memory.
- **Google:** an account with the same verified email links to the existing user. A callback URL is
  accepted only on `APP_URL`, and a failed Google sign-in returns to `/sign-in?error=…`.
- **Account deletion** (route in Phase 13): `anonymizeUser` keeps the `users` row as "Deleted user",
  clears its email, picture and UPI ID, and deletes the auth user, its sessions and linked accounts,
  in one transaction.
- **Web:** `/sign-in` → `/sign-in/verify` → `returnTo` (only a path on this site; see
  `safeReturnTo`). The `_authed` layout route checks the session before rendering, and any 401 from
  the API sends the user back to sign in.

## Groups, members and invites

- **Membership is the authorization primitive.** `requireMembership` guards every
  `/groups/:groupId/*` route: an active membership in a group that isn't deleted, or 404 (a
  malformed ID included), so group IDs can't be probed. A test matrix checks every group route
  for someone signed out, a stranger, a former member, a member and the owner.
- **Permissions** (`modules/groups/policies.ts`, pure): any member adds people, creates invites,
  renames; the owner removes members and deletes the group (403 `NOT_PERMITTED` otherwise).
  Removing, leaving and deleting need the person's (or everyone's) balance to be zero in every
  currency, read from the ledger view. When the owner leaves, the longest-standing member with an
  account becomes owner; with nobody left who can sign in, the group closes.
- **Friendships** are two-person groups (`kind = 'direct'`, one row per pair in `direct_pairs`,
  smaller UUID first) with no owner. They can't be renamed, left, deleted or given more members
  (422 `CANNOT_MODIFY_DIRECT_GROUP`), and take only an invite aimed at the placeholder friend.
  `POST /friends` finds or creates one; two racing requests end with one group, because the
  loser's `direct_pairs` insert fails and its transaction rolls back.
- **Adding people:** someone I share an active group with (by ID), or a new placeholder (a name,
  maybe an email). An email is only ever a hint on the placeholder, never matched against
  accounts: the person with that address sees it in `GET /claims` and claims it. So adding
  someone never reveals whether they have an account, and nobody joins a group without agreeing.
- **Invites:** 32 random bytes (base64url), of which only the SHA-256 is stored; valid 30 days,
  multi-use, revocable by their creator or the owner. The preview (`GET /invites/:token`) is
  public and limited to 30 a minute per IP. Accepting joins as a new member (or brings back a
  former one), or claims a placeholder.
- **Claiming** (`modules/claims/merge.ts`, Blueprint 5.3 with the corrections): lock the
  placeholder; abort with `MERGE_CONFLICT` if the claimer has any membership row in its groups;
  for a friendship with X where the claimer already has one with X, move the placeholder's
  transactions into theirs and close the duplicate; repoint memberships, payer and share rows;
  rename the placeholder to the claimer in the split input of every transaction naming it
  (`rewriteSplitInputs`, deleted ones too) and bump those versions, so a form left open from before
  the claim gets `VERSION_CONFLICT` instead of a member error; set `merged_into`; record
  `member.claimed`. The activity log is never rewritten. Only the version changes besides the
  input: `updated_at` feeds the I8 check and `updated_by` would credit an edit nobody made.
- **Claims made before the split input was renamed** are repaired by
  `modules/claims/repair.ts`, which the pre-deploy step runs after the migrations (idempotent; it
  prints a count). It's a script, not a SQL migration, because the rename needs core's
  `renameInSplit` and canonical order; `pnpm --filter @fairshare/api repair:split-inputs` runs it
  alone.
- **Locks** are `FOR NO KEY UPDATE`: they queue writers on the same group or placeholder without
  blocking foreign-key checks from rows that merely reference it. Plain `FOR UPDATE` deadlocked
  two claims of one placeholder through two groups' invites.
- **Friend balances** (`modules/balances/pairwise.ts`): per group and currency, core's `simplify`
  turns the members' nets into transfers, and the ones between me and each person add up. They
  sum to my own nets, so screens can't disagree. `GET /friends` lists my friendships plus anyone
  I have a non-zero balance with.
- Every write records its activity entry in the same transaction (`recordActivity`).

## Expenses

- **Routes:** `POST /groups/:id/expenses` and `GET /groups/:id/transactions` sit behind
  `requireMembership`. `/transactions/:id` (get, `PUT`, `DELETE`, `POST …/restore`, `GET …/history`)
  loads the transaction and checks the caller is an active member of its group, or answers 404.
- **Creating** (`modules/transactions/service.ts`): the client makes the ID (UUIDv7) and core's
  `computeShares` seeded with it, so the browser's preview is exactly what is saved. The server
  checks the group's currency (`CURRENCY_MISMATCH`), the date (up to a year ahead), that everyone
  named is a member (`NOT_A_MEMBER`) and still active (`MEMBER_INACTIVE`), then core's sums and
  invariants, and inserts the transaction, its lines and `transaction.created` in one database
  transaction. The same ID again: the same body from the same person returns the stored expense
  (200); anything else is `ID_CONFLICT` (C6).
- **Editing** replaces the whole expense (C9) with `If-Match: "<version>"`: no header is 428
  `IF_MATCH_REQUIRED`, a stale one 409 `VERSION_CONFLICT` with `details.currentVersion`, a deleted
  expense 409 `TRANSACTION_DELETED`. The row is locked `FOR NO KEY UPDATE`; the payer and share rows
  are replaced; the version goes up; `transaction.updated` records before and after snapshots. An
  unchanged body changes nothing.
- **An unchanged split keeps its stored shares.** When an edit leaves the amount and split input as
  stored, the server keeps the stored shares instead of recomputing (and the edit form shows them).
  They're normally identical (I5); after a claim they can differ by a paisa, because rounding ties
  go by position in user-ID order and the claimer's ID can sort elsewhere. Any real change to the
  split or amount recomputes.
- **Delete and restore** take `If-Match` too. Delete is soft (the ledger view drops it at once);
  restore needs everyone in it to still be an active member.
- **The group row is share-locked** while an expense is written. Membership changes hold
  `NO KEY UPDATE` on it, so an expense naming someone and that person's removal can't both succeed:
  either the removal sees the new balance, or the expense sees a former member.
- **The list** is keyset-paginated: `ORDER BY occurred_on DESC, id DESC`, with an opaque base64url
  cursor of the last `(occurred_on, id)`, which stays correct while expenses are added. Filters:
  search (`ILIKE` on the `tx_search` trigram expression, `%` and `_` matched literally), person,
  type, date range, deleted ones.
- **History** reads the activity log for the transaction; a claimed placeholder shows as whoever
  claimed it (`users.merged_into`). The web app turns snapshot pairs into sentences with core's
  `diffSnapshots`.
- **Web:** the Add Expense form is a modal route (`/groups/:id/expenses/new`, Back closes it).
  Saving is optimistic: the expense appears at once with an "Added · Undo" toast; on failure the
  list rolls back and the form reopens with the same ID. Editing (`/transactions/:id/edit`) sends
  `If-Match` and offers a reload on a conflict.
- **The split sheet** (Phase 11): one payer or several (with "Split payment equally"), and Equal ·
  Exact · % · Shares, with what's left to assign and "Assign remaining to…" / "Fill remainder".
  The form's state and every rule live in `features/expenses/split-draft.ts` (no React); every
  amount it shows comes from core's `computeShares` seeded with the expense's ID, so it's what
  the server saves. Each method keeps its own inputs, switching tabs starts from the current split,
  and only entries above zero are sent. Edits reopen from `splitInput` exactly as entered. The last
  single payer and equal-split participants are remembered per group on the device.

## Bills

People can attach a bill (a photo or a PDF, at most 5 MB, one per expense) when adding an expense,
and add, replace or remove it when editing. Everyone active in the expense's group can see it. The
plan and its decisions are in [docs/plans/bill-upload.md](docs/plans/bill-upload.md); setting up the
bucket is in [docs/operations.md](docs/operations.md), section 8.

- **Storage:** an S3-compatible bucket (`lib/object-store.ts`, SigV4 through `aws4fetch`,
  path-style URLs): Cloudflare R2 on staging and production, SeaweedFS (`docker-compose.yml`)
  locally and in CI, an in-memory store in tests. The four `STORAGE_*` variables go together;
  without them `GET /features` says `receipts: false`, the web app hides the field, starting or
  attaching a bill answers 503 `STORAGE_UNAVAILABLE`, and a saved bill's file answers 404.
- **On the device** (`apps/web/src/features/bills/prepare.ts`): a photo is decoded upright, scaled
  by core's `receiptPhotoSize` (1,600 px on the long side, wider for tall receipts; refused under
  600 px) and saved again as a JPEG at 0.85, which drops its location and other metadata. A PDF
  goes as it is, with its name cleaned. A photo the browser can't decode (HEIC outside Safari) is
  refused with what to do instead.
- **Uploading:** `POST /groups/:id/receipts {id, contentType, byteLength, fileName?}` (the device
  makes the UUIDv7; the same body again is a replay with a fresh URL) creates the row and answers
  with a presigned PUT to `incoming/<id>`, valid 5 minutes, that signs the type and exact length.
  The browser PUTs the file straight to the bucket, with progress, retrying once with a fresh URL.
  Limited to 10 a minute per person.
- **Attaching** happens with the expense: `CreateExpense.receiptId`, or `UpdateExpense.receiptId`
  (left out keeps the bill, `null` removes it, another ID replaces it). In the expense's database
  transaction, with the receipt row locked, the bill must be the caller's, uploaded in this group,
  not attached or deleted (409 `RECEIPT_UNAVAILABLE`); in the bucket with its declared type and size
  (409 `RECEIPT_NOT_UPLOADED`); and really a JPEG (a frame header) or a PDF (`%PDF-`) (422
  `RECEIPT_FILE_INVALID`). It's then copied to `kept/<id>` and `attached_at` is set; the incoming
  copy is deleted after the commit, and the kept copy again if the transaction fails. Each change
  is a new version, and the activity snapshot's `receiptId` makes the history say "added a bill",
  "changed the bill" or "removed the bill".
- **Every transaction carries `receipt`:** `{id, contentType, byteLength, fileName, deletedReason}`
  or null. A deleted bill stays on its expense, so the page can say why it's gone.
- **Serving:** `GET /receipts/:id/file` through the API, never from the bucket, so access is checked
  on every request: the uploader until it's attached, then everyone active in the expense's group;
  anyone else, and any deleted bill, gets 404. A photo is served with any metadata stripped again
  (`lib/jpeg.ts`); a PDF inline with its name. Both `Cache-Control: private, max-age=300` under the
  app's own CSP. There's no `sandbox` CSP on PDFs: Chrome won't show a PDF in a sandboxed document,
  and the security-headers middleware sets the one policy for every response.
- **Deleting is permanent and two-step.** The row is marked (`delete_requested_at`,
  `deleted_reason`) in the transaction that decides it, and from then on it's never served; after
  the commit the file is deleted and `file_deleted_at` set (`storage_key` cleared). When:

  | When                                                                           | `deleted_reason`  |
  | ------------------------------------------------------------------------------ | ----------------- |
  | Its expense is deleted (a restore brings the expense back alone)               | `expense_deleted` |
  | A payment recorded, edited or restored leaves every balance at 0               | `group_settled`   |
  | The group is deleted (it must be settled first)                                | `group_settled`   |
  | Another bill replaces it                                                       | `replaced`        |
  | It's removed from its expense                                                  | `removed`         |
  | Its uploader discards it (`DELETE /receipts/:id`) or their account, unattached | `discarded`       |
  | It's never attached within 24 hours                                            | `abandoned`       |

  An expense that leaves balances at zero on its own deletes nothing; only a recorded payment is
  "settling up". Account deletion keeps the person's attached bills (the group's record).

- **The sweep** (`startBillSweep`), in the server process at start and every 10 minutes, finishes
  file deletions that failed and marks abandoned uploads. It assumes one replica. A lifecycle rule
  on the bucket's `incoming/` (1 day) is the backstop for uploads.
- **Claiming** a placeholder friend moves the friendship's bills with its expenses (`receipts.group_id`).
- **Web:** "Attach bill" in the expense form uploads at once; Save waits for an upload in progress
  and is off while one has failed (Retry or Remove). The expense page shows a photo full screen or
  "Open PDF" in a new tab; lists show a paperclip. The state lives in `features/bills/bill-state.ts`
  (no React). A save the server refused reopens with its bill.

## Balances

- **Never stored** (Blueprint 4.6): every read sums the ledger and simplifies in core
  (`modules/balances/`). Nothing derived is written anywhere.
- **`GET /groups/:id/balances`** reads the group's payer and share rows once, summed per person,
  currency and type (`ledgerTotals`). From that one read come each member's net, core's `simplify`
  transfers (after `assertNetsSumToZero`, I6), the caller's own net and payments, and the
  explanation: paid and share of expenses, then settlement money sent and received, so
  `net = paid − share + sent − received`. Every active member is listed, at zero if settled; the
  group's currency always has an entry.
- **That query reads the tables, not the `ledger` view.** It is the view's definition (live
  transactions only) plus the type; joining the view back to `transactions` for the type made the
  endpoint a third slower at 5,000 expenses. Home and the friend endpoints use the view, and a test
  checks the two agree.
- **Friend balances** (`pairwise.ts`): in each group I'm in, simplify, then keep the transfers
  between me and each person (+ they owe me). Summed over everyone, these equal my net in the group,
  so the friend list, the friend page and Home always agree.
- **`GET /home`:** totals per currency add my net in each group, positives and negatives apart
  (Blueprint 4.6); regular groups with my net, newest activity, balances first; people from the
  same friend list as `GET /friends`.
- **`GET /friends/:userId`:** every group we're both active in, each with what we settle there
  (zero rows included), and the total. 404 when we share no group, including myself.
- **Web:** the Balances tab (my position, suggested payments, everyone's balance with its
  explanation, the simplification note), my position above the group tabs, Home's totals and
  lists (settled ones folded away), the "＋ Expense" picker, and the friend page
  (`/friends/:userId`, with its own Add Expense route over it). The sidebar reads Home too.
- **Invalidation** (`apps/web/src/lib/invalidation.ts`) is one map from each kind of change to the
  query keys it makes stale; every mutation goes through it.

## Settlements

- **A settlement is a transaction** (Blueprint 4.8, C2): `POST /groups/:id/settlements` stores "from
  paid to" as one payer row (from) and one share row (to) for the same amount, with the fixed
  description "Settlement", `note` as notes and `reference` as `payment_ref`. Core's
  `settlementLines` rejects paying yourself (SETTLEMENT_SAME_USER); the service checks the group's
  currency, the date and that both people are active members, holding the group still meanwhile;
  the database trigger checks the shape again at COMMIT (I9).
- **Same paths as expenses** (`modules/transactions/service.ts`): one `create` (client ID,
  idempotent replay, ID_CONFLICT for anything else with that ID) and one `edit` (If-Match, no-op
  when unchanged, an activity entry with before and after), each given how to check and build its
  type. Delete and restore were already shared.
- **`PUT /transactions/:id` takes the stored type's body:** `UpdateExpense` for an expense,
  `UpdateSettlement` for a settlement. The route only requires JSON; the service checks access
  first (so a stranger gets 404 whatever they send) and then validates against the right schema
  (`parseBody`, the same VALIDATION_FAILED as `validate`). A transaction never changes type.
- **Snapshots** of a settlement include `paymentMethod` and `paymentRef`, so a change of method alone
  is a real edit with its own history line. Expense snapshots leave both out and are unchanged.
- **Overpaying is allowed** and simply flips the balance. The web app asks first
  (`features/settlements/payment.ts`): a payment is "over" when it's more than the payer owes in
  the group, or more than the recipient is owed. An edit is checked against the balances without
  the payment being edited.
- **Web:** "Settle" on every suggested payment and "Record a payment" on the Balances tab open the
  form as a modal route over the group (`/groups/:id/settle?from=&to=`), pre-filled from the
  suggestion. The friend page has "Settle" on each group with a balance (C5: one group at a time),
  over the friend page (`/friends/:userId/settle?groupId=`). Payments show in the history as "Bilal
  paid you · Payment · UPI", open to a payment page, and edit in the same form. A changed balance
  briefly lights up (`lib/use-flash.ts`).

## Activity

- **One log, three readers** (Blueprint 4.9): `GET /activity` (my feed), `GET /groups/:id/activity`
  (one group's history) and `GET /transactions/:id/history`. All present entries through
  `modules/activity/present.ts`.
- **What my feed shows** (`modules/activity/repo.ts`, `visible`):
  - In groups I'm active in: entries since I joined, so joining an old group doesn't flood the
    badge. A claimed placeholder's membership keeps its original `joined_at`, so whoever claims
    it sees its history.
  - A deleted group keeps only its "deleted" entry. A friendship's `group.created` is left out;
    its "added as a friend" entry tells the story.
  - In groups I've left: only my removal, so I learn why the group is gone.
- **A group's feed** is that group's whole history, for any active member.
- **Unread:** someone else's entry newer than `users.activity_seen_at`, which
  `POST /activity/seen` sets to now. It's a property of the entry, so a group's count is my feed's
  count narrowed to that group.
- **Paging:** newest first by ID (insertion order), keyset cursor on the ID. The feed first reads
  my membership rows, then the log through its `(group_id, id)` index.
- **Claimed placeholders:** the log is append-only and keeps naming the placeholder. The presenter
  shows the claimer instead, in the actor, the target and inside before/after snapshots (payers,
  shares, the split's input, a new owner). `involvesMe` counts placeholders I claimed as me.
- **`people`** in a feed response: everyone the page's snapshots name, so the web can write
  "Bilal paid you" without loading every group.
- **Web:** the Activity tab (`features/activity/describe.ts` turns each verb into a sentence, an
  optional detail line and my effect), an unread badge on both navigations ("Activity (3 unread)"
  to screen readers), refreshed every minute and on focus, and cleared on visiting.
- **New and mine:** each entry says whether it's `unread` (by the same SQL rule as the count).
  Visiting fetches the feed first, keeps that visit's unread rows tinted and labelled "New", then
  marks everything seen and updates the cached feed, so coming back shows them plain. Others'
  changes that involve me are in bold; the tint is only ever "new".
- **History search and filters:** the Expenses list has a search box and chips for person, type,
  dates and "Show deleted" (deleted rows have Restore). On a group's page they live in the URL.
- **Modal routes and Back** (`lib/modal-route.ts`): a page that opens its own modal route (Add
  expense, Settle, Edit) marks it, and closing goes Back to that page, so a later Back doesn't
  reopen the dialog. Otherwise closing replaces the modal's entry with its page.

## Typed entry

- **Rules first, in the browser** (Blueprint 8.1, 8.2): `packages/core/src/parse/rules.ts`
  (`parseRules`) reads simple sentences instantly, without any service:
  - amounts: ₹2,400, rs 2400, 2.4k, INR 2400; another currency is not used;
  - people: "with A, B and C", "between A & B", "with everyone", bare member names;
  - payers: "I paid", "X paid", "paid by X";
  - "split equally"; today / yesterday.
- **Confidence:** high only when exactly one amount is found and no unsupported instruction appears
  (%, only, except, half, each, debts, other dates, Hindi/Hinglish grammar). It is never a guess:
  "taxi paid" or an unknown name before "paid" is a doubt, not a payer.
- **Names to members** (`resolve/resolve.ts`, C7): case- and accent-insensitive.
  - Stages: the whole name, then word prefixes or one word of the name, then one typo for 5+
    letters.
  - "me / I / maine / mujhe" are the person typing.
  - The result: resolved, ambiguous (candidates) or unknown.
- **Group choice from Home** (`resolve/groups.ts`): the most names resolved, a friendship when one
  other person is named, then the latest activity.
- **Web** (`features/ai/`):
  - `applyEntry` turns a sentence into the form's draft, plus chips for unsettled names and the
    fields it filled (highlighted until edited).
  - Not understood: what was found, the sentence as the description, and "Couldn't fully
    understand. Please check the details."
  - Chips: "Which Rahul?" or "Amit isn't in Goa Trip: Add as new member / Remove". Save waits for
    them.
  - From Home, the sentence picks its group and is handed over in memory (never in the address) to
    that group's form.
- **Saving** is the normal create; nothing about typed entry writes anything else.

### The LLM path (Phase 15)

- **When:** only a sentence the rules can't fully read (low confidence) goes to the server, as
  `POST /ai/parse-expense` `{text, groupId?, today}` (Blueprint 8.1). The bar shows "Reading it…";
  the rules' reading is already in the form meanwhile.
- **On the server** (`apps/api/src/modules/ai/service.ts`):
  1. the rules run again, authoritative: a sentence they settle completely is answered
     `path: 'rules'` with no model call (and isn't counted against any limit);
  2. otherwise the providers are tried in order (`AI_PRIMARY_*`, then `AI_FALLBACK_*`), each with
     the per-call timeout (`AI_TIMEOUT_MS`, 8 seconds): an error, timeout, 429 or an answer that
     fails zod moves on to the next;
  3. the first valid extraction (`LlmExpenseExtraction`, strings for every number) becomes a draft
     through core's `draftFromExtraction`: amounts through `readAmount`, percentages through
     `parsePercent`, names through `resolveName`, with a total added up from exact amounts when
     none was written (`draftFromModel`);
  4. nothing valid, AI off or the budget spent: `path: 'fallback'`, what the rules found with the
     sentence as the description. Never a dead end (Blueprint 8.8).
- **What the model is told** (prompt `parse-expense.v1`, versioned and logged): the sentence,
  today, the group's currency and the writer's name. Never other members' names or any IDs (C7):
  names come back as text and core matches them. No tools; the message is data, not instructions.
- **Providers** (`modules/ai/provider.ts`): one interface (`generateStructured`, with `images`
  reserved for receipts) and one implementation for any OpenAI-compatible API
  (`providers/openai-compatible.ts`): Groq first, Cloudflare Workers AI second. Strict JSON Schema
  output, or JSON mode with the schema in the prompt (`AI_*_SCHEMA_MODE`), and per-model extras
  (`AI_*_EXTRA_PARAMS`). Model names, URLs and keys are environment variables, so a retired model
  is a configuration change. Tests use `providers/fake.ts`; the end-to-end tests run the real
  client against a local stand-in (`e2e/scripts/llm-stub.ts`).
- **The answer** (`ParseResult`): the draft in the form's terms (`amount`, `description`,
  `occurredOn`, `payerId`, `splitMethod`, `split` with settled people only), `resolutions` for
  every name (resolved, ambiguous with `UserRef` candidates, unknown; each with its role and split
  value) and `issues` (sums, an amount in another currency, a bad date). The web app applies it
  with `applyParsed`: unsettled names become the same chips, now carrying their typed value, and
  the fields it filled are highlighted. From Home the server also picks the group from the names
  it found, and the read is handed to the form with the sentence, so it isn't read twice.
- **Logged** in `ai_requests`, one row per provider call: provider, model, prompt version, the
  sentence, tokens, cost, latency, outcome. A saved expense sends `aiRequestId`, which the create
  checks is the person's own and stores with `source = 'ai_text'` (the acceptance rate is the share
  of requests with an expense pointing back).
- **Limits** (Blueprint 8.9): 10 model calls a minute per person (in memory) and 100 a day
  (counted in `ai_requests` over 24 hours), answered 429 `AI_RATE_LIMITED` with `Retry-After`; the
  web app says "Try again in a minute" and the rules' reading stays. Per provider, a daily token
  cap (`AI_*_DAILY_TOKENS`, kept under the free tier) skips it for the rest of the UTC day; a
  global spend budget (`AI_DAILY_BUDGET_MICROS`) stops all calls; `AI_ENABLED=false` is the kill
  switch.
- **Forgetting:** the sentence is cleared after 30 days by the nightly maintenance job
  (`packages/db/src/maintenance.ts`) and at once when the person deletes their account. The
  privacy notice says exactly this; `apps/api/src/privacy-notice.test.ts` keeps them in step.
- **The boundary:** the AI module can't reach the transactions module or the transaction tables:
  an ESLint rule and `apps/api/src/architecture.test.ts` (which also catches an inline disable).
- **Evaluation** (`modules/ai/eval/`): 105 sentences (English, Hinglish, edge cases) with what a
  correct reading gives, scored per field through `draftFromModel`. CI scores the golden answers
  (must be 100%) and every recorded run in `eval/snapshots/` against the release gate: amounts
  ≥ 95%, people ≥ 90%, payer ≥ 90%, split method ≥ 90%. `pnpm --filter @fairshare/api eval:parse`
  runs it against the configured model and records a snapshot.

## Hardening

**Account deletion** (`DELETE /me` with `{confirm: "DELETE"}`; Blueprint 4.1), in one database
transaction:

- In each group: settled there, the person leaves (a friendship too, which otherwise can't be
  left); still owing or owed, they stay, as "Deleted user", so the others can record what's paid
  back and the owner can remove them afterwards. An owner hands over to the longest-standing
  member with an account; with none left, the group closes. Every group gets a `member.deleted`
  entry (`after: {left, newOwnerId?}`).
- Bills they attached stay with their expenses (the group's record); uploads they never attached
  are marked `discarded` and their files deleted after the commit.
- The person's row is kept (transactions point at it) but cleared: name "Deleted user", no email,
  picture or UPI ID, `deleted_at` set. The auth user, its sessions, linked accounts and any pending
  sign-in code are deleted. The response clears the browser's cookies and storage.
- `UserRef.isDeleted` lets the web app leave deleted accounts out of new expenses (default split,
  the split sheet, typed entry) while keeping them in settle-up, and never offers them to add
  (`GET /people`) or as a group's next owner.

**Rate limits** (Blueprint 9.1), in memory (one replica):

| Route group                           | Limit                                                      |
| ------------------------------------- | ---------------------------------------------------------- |
| Every signed-in `/api/v1` route       | 120 a minute per user                                      |
| `GET /invites/:token` (public)        | 30 a minute per client IP                                  |
| `/api/health`, `GET /sign-in-options` | 60 a minute per client IP, together                        |
| `/api/auth/*` (Better Auth)           | Its own per-IP limits, stricter on sign-in; set explicitly |
| Sign-in codes                         | 3 per email address per 10 minutes                         |
| Typed entry's model calls             | 10 a minute and 100 a day per user (`AI_RATE_LIMITED`)     |
| Starting a bill upload                | 10 a minute per user (`RATE_LIMITED`)                      |

Over a limit: 429 `RATE_LIMITED` with `Retry-After`. The client IP comes from
`CLIENT_IP_HEADERS`.

**Installable app** (`vite-plugin-pwa`, `generateSW`): a manifest with "any" and "maskable" icons
(rendered from SVG by `e2e/scripts/render-icons.ts`), and a service worker that precaches the app
shell only, never API responses, so nothing financial is shown stale from a cache. Any app address
opens offline from the cached shell. A new version downloads in the background and waits for the
person to choose "Reload" (`registerType: 'prompt'`), so nothing typed is lost. While offline a
banner says so and every submit button is disabled (in `Button`, for `type="submit"`); keyboard
shortcuts that save check too. The service worker is registered from the app's code (an injected
inline script would break the CSP), and `/sw.js` is served `no-cache`.

**zod and the CSP.** zod 4 compiles object schemas with `new Function` when it can, and finds out by
trying as the first schema is built; under the CSP that try is reported as a violation. The
contracts package switches it off (`jitless`) in its first import, which is why its
`package.json` has no `"sideEffects": false`: Rolldown would drop that import.

**Errors and states.** `ERROR_COPY` (`apps/web/src/lib/errors.ts`) is a full record of every error
code, so a new code without copy fails the type check. While offline, any failure reads "Can't
reach FairShare". Every screen loads with a skeleton shaped like its content, shows an error with
Retry and the request ID, and has an empty state.

**Accessibility.** Every screen is checked by axe (WCAG 2.1 A and AA, contrast included) in light
and dark themes on desktop and phone sizes, plus a keyboard pass that every Tab stop is named and
shows focus. Colours that only failed together (muted text on the accent and grey backgrounds) were
fixed in the tokens.

**Legal pages.** `/privacy` and `/terms` are open to everyone and linked from sign-in and
Settings. Each statement in the privacy notice describes what the code does; change them together.

## Deployment

- **One image** (`Dockerfile`): build web and API, then `pnpm deploy --prod` the API. tsup bundles
  the workspace packages into `dist/`, so the image holds only the bundle, its third-party
  dependencies, the web build and the migrations. It runs as the unprivileged `node` user.
- **Pre-deploy step:** `node dist/migrate.js` applies migrations and reference data with the owner
  role, over `MIGRATION_DATABASE_URL` (falling back to `DATABASE_URL`). It is idempotent. The
  server itself connects as a login role that is a member of `fairshare_app`.
- **Staging** runs on Railway with Neon Postgres in Singapore. Railway's service settings
  (Dockerfile build, pre-deploy migrations, health check, one replica) live in its dashboard and
  are listed in [docs/deploy-staging.md](docs/deploy-staging.md); Railway stopped reading
  `railway.json` (Config as Code is deprecated). Railway deploys `main` after CI passes, and
  `.github/workflows/staging-smoke.yml` smoke-tests each successful deploy. Because Railway's
  "Wait for CI" counts every Actions run on a commit, a failed smoke run also blocks redeploys of
  that commit until it is re-run (see the runbook).
- **Health check:** `/api/health` answers 503 when `SELECT 1` fails, and logs the Postgres error
  code and message (never the connection string) with the request ID.
- **Configuration** is environment variables validated at boot (`apps/api/src/config/env.ts`); the
  server refuses to start on a bad value. Browser values (`VITE_*`) are build arguments, because
  Vite bakes them into the bundle. They are public: never a secret.
- **CI** builds the image on every push, runs its migrations twice against a fresh Postgres, starts
  it and runs `scripts/smoke-test.sh`, the same check that runs against staging after a deploy.
  A separate job runs the end-to-end tests. One replica is required for now: the rate limits (the
  API's and Better Auth's) keep their counts in memory, and the bill sweep runs in the server
  process.
- **Operations:** the nightly invariant check, nightly maintenance (forgetting typed sentences
  after 30 days), nightly encrypted backups and the quarterly restore test are GitHub Actions
  workflows, described in [docs/operations.md](docs/operations.md), with the bills bucket's setup.
- **Bills** are off until the `STORAGE_*` variables are set; the bucket is never backed up, by
  design (a backup would keep deleted bills).
- **Shutdown:** on SIGTERM the server stops accepting connections, finishes in-flight requests,
  closes the pool and flushes Sentry, or exits after 10 seconds regardless.

## Database

- **Migrations** live in `packages/db/migrations`. 0000 (extensions), 0002–0003 and 0005 (the
  bills table's grants) are hand-written SQL; 0001 and 0004 (`receipts`, and `transactions.receipt_id`)
  are generated from `src/schema` by drizzle-kit. `pnpm db:migrate` applies them and then
  upserts the reference data (currencies), so every environment has the same currencies.
- **Ledger checks at COMMIT:** deferred constraint triggers verify Σ payers = Σ shares = amount and
  the settlement shape. Violations raise `check_violation` with constraint `transaction_sums` or
  `settlement_shape`; `isLedgerInvariantError` recognizes them, and they always mean a bug.
- **Roles:** `fairshare_app` (the API) and `fairshare_readonly` (the nightly job) are NOLOGIN group
  roles created by migration 0003. Data is soft-deleted, so the app has DELETE only on payer/share
  rows, `direct_pairs` and Better Auth's tables, only INSERT/SELECT on `activity_log`, and no
  DELETE on `receipts` (a deleted bill keeps its row, with `file_deleted_at`). Each
  environment's login user is made a member outside migrations. Locally the app connects as the
  owner, which bypasses grants (but not the append-only trigger).
- **Tests** run against real Postgres: one migrated template database per run, cloned per test file
  (`@fairshare/db/testing`). Each package that runs integration tests names its own template
  (`TEST_TEMPLATE_DATABASE`), because turbo runs packages' tests at the same time.
- **End-to-end tests** (`e2e/`, `pnpm e2e`) run the production build (`pnpm build` first) on its own
  database, in Chromium at desktop and phone sizes, reading sign-in codes from Mailpit and keeping
  bills in a bucket of its own (`fairshare-e2e`) on the local SeaweedFS. Any browser console error
  (a CSP violation, say) fails the test.

## Validation layers

1. Browser: React Hook Form + the contracts zod schema, for instant feedback.
2. API boundary: the same zod schema (strict objects, unknown keys rejected).
3. Core: semantic rules such as "shares sum to the total".
4. Database: CHECK constraints and a deferred trigger, as the last line of defense.

## Financial invariants

| #   | Invariant                                                                                                            | Enforced in                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| I1  | Σ payers = transaction amount                                                                                        | core, DB deferred trigger, property tests                     |
| I2  | Σ shares = transaction amount                                                                                        | core, DB deferred trigger, property tests                     |
| I3  | Each transaction's ledger sums to 0 (follows from I1 + I2)                                                           | core, DB trigger, property tests                              |
| I4  | Deleted transactions don't affect balances                                                                           | ledger view filter, integration tests                         |
| I5  | Same input + same ID ⇒ identical shares (or the shares stored before a claim); edit then revert ⇒ identical balances | core (seeded, canonical order), service, tests                |
| I6  | Group nets sum to 0 per currency                                                                                     | core assert on read, nightly check                            |
| I7  | Simplification preserves nets, uses ≤ n − 1 transfers, all amounts > 0                                               | core, property tests                                          |
| I8  | Payers and participants are active members at write time                                                             | service, integration tests                                    |
| I9  | Settlement: one payer, one share, equal amounts, from ≠ to                                                           | core, service, DB                                             |
| I10 | Every amount is a positive safe integer ≤ cap, never fractional                                                      | core, zod, DB CHECK                                           |
| I11 | Activity is written for every financial mutation                                                                     | service (same DB transaction), append-only DB                 |
| I12 | A live transaction's split input never names a claimed placeholder                                                   | claim (same DB transaction), pre-deploy repair, nightly check |
| I13 | An expense's bill was uploaded in the expense's group                                                                | attach check, claim (same DB transaction), nightly check      |
| I14 | A deleted expense's bill is marked for deletion                                                                      | delete (same DB transaction), nightly check                   |

The nightly invariant job looks for violations of I1–I3, I6, I8, I12, I13 and I14, and for bill
deletions decided over a day ago whose file is still in the bucket (`unfinishedReceiptDeletions`:
the sweep is failing). In a correct system its report is always empty.

## Plan corrections

Issues found while reviewing the implementation plan, and the phase that resolves each.

| Issue                                                                                                                                                                                                                     | Resolution                                                                                                                                                                                                                                                        | Phase    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| The sum trigger reads `NEW.transaction_id` on `transactions` rows, which errors in PL/pgSQL                                                                                                                               | **Done:** one function per kind of table, deferred to COMMIT, also on DELETE (migration 0002)                                                                                                                                                                     | 3        |
| I9 has no database enforcement for settlements                                                                                                                                                                            | **Done:** the same trigger raises `settlement_shape` (migration 0002)                                                                                                                                                                                             | 3        |
| `activity_log` is append-only, yet the merge rewrites `target_user`                                                                                                                                                       | **Done:** a trigger rejects UPDATE/DELETE, and the merge leaves `target_user` alone; readers resolve old IDs through `users.merged_into` (done in Phase 10, snapshots included)                                                                                   | 3, 6, 10 |
| Settlement body (`note`, `reference`) doesn't map to `description`, `notes`, `payment_ref`                                                                                                                                | **Done:** `settlementColumns` / `settlementInput` in contracts; description is fixed "Settlement"                                                                                                                                                                 | 2, 9     |
| The domain-user hook runs outside the auth library's DB transaction                                                                                                                                                       | **Done:** `requireUser` ensures the domain user exists (idempotent, cached)                                                                                                                                                                                       | 5        |
| Invite tokens appear in URL paths                                                                                                                                                                                         | **Done:** request logs show `[token]`; `Referrer-Policy: no-referrer`; browser error reports are scrubbed (`lib/redact.ts`)                                                                                                                                       | 4, 6     |
| Merge conflict check only considers active memberships                                                                                                                                                                    | **Done:** any membership row, active or not, conflicts (and the primary key backs it up)                                                                                                                                                                          | 6        |
| Ownership can pass to a placeholder when the owner leaves                                                                                                                                                                 | **Done:** passes to the longest-standing active member with an account; with none left, the group closes                                                                                                                                                          | 6        |
| Direct groups: "no invites" conflicts with "targeted claim link"; direct-group ownership is undefined                                                                                                                     | **Done:** a friendship has no owner and takes only invites aimed at its placeholder friend; it can't be renamed, left or deleted                                                                                                                                  | 6        |
| The same person can exist as several placeholders                                                                                                                                                                         | **Done:** placeholders in different groups can each be claimed; two in the same group conflict, and the group removes one                                                                                                                                         | 6        |
| Signing up with a placeholder's hinted email offers nothing                                                                                                                                                               | **Done:** `GET /claims` offers them; claiming is the same merge as an invite                                                                                                                                                                                      | 6        |
| Adding someone by email adds their account directly: it reveals who has an account, and adds people without asking                                                                                                        | **Done:** adding by email always makes a placeholder with the email as its hint; the person is offered to claim it                                                                                                                                                | 6        |
| A group's balance explanation (`paid`, `share`) folds settlement money in, so "paid · share" no longer explains a net once someone settles                                                                                | **Done:** the breakdown reports settlement money apart (`sent`, `received`)                                                                                                                                                                                       | 8        |
| Activity snapshots omit a settlement's `paymentMethod` / `paymentRef`, so changing only those leaves no visible diff                                                                                                      | **Done:** both are in a settlement's snapshot (expenses leave them out) and in `diffSnapshots`                                                                                                                                                                    | 9        |
| The `groups.name` CHECK (`kind = 'direct' OR length(name) BETWEEN 1 AND 60`) accepts a regular group with a NULL name                                                                                                     | **Done:** explicit `name IS NOT NULL`, and direct groups must have no name                                                                                                                                                                                        | 3        |
| Grants can't make `activity_log` append-only when the app connects as the table owner (the default on Neon)                                                                                                               | **Done:** an append-only trigger on top of the grants                                                                                                                                                                                                             | 3        |
| A percent or shares split read back from Postgres serialized differently from the same split in a request (jsonb reorders each entry's keys), so an unchanged edit made a new version and an idempotent retry was refused | **Done:** `canonicalSnapshot` rebuilds every entry with fixed keys; core and API tests compare the serialized text                                                                                                                                                | 11       |
| ISO 4217 gives IDR 2 decimals, but CLDR/Intl formats it with 0                                                                                                                                                            | **Done:** IDR stored with 0 decimals; a test keeps every currency in step with Intl                                                                                                                                                                               | 3        |
| Claiming a placeholder repointed payer and share rows but not `split_input`, so an edit reopened with the placeholder, who isn't a member any more, and saving failed                                                     | **Done:** the claim renames it in every split input (`renameInSplit`) and bumps the version; an unchanged split keeps its stored shares; the pre-deploy step repairs older claims; the nightly check covers it (I12). See `docs/dev-log/fix-claim-split-input.md` | Fix      |
| The parse result's draft was `CreateExpense.partial()`, but a payer line needs an amount, and the text often names the payer without one                                                                                  | **Done:** `ParsedExpense` with `payerId` and `splitMethod`; each name's resolution carries its role and its split value, so answering a chip fills it in                                                                                                          | 15       |
| The plan's provider was Anthropic; the requirement is a free tier that doesn't train on users' sentences                                                                                                                  | **Done:** one OpenAI-compatible client for Groq (primary) and Cloudflare Workers AI (fallback); models, URLs and keys are environment variables                                                                                                                   | 15       |
| A daily _cost_ budget can't protect a free tier (it costs nothing until it refuses)                                                                                                                                       | **Done:** a per-provider daily token cap besides the cost budget; past it the next provider is used                                                                                                                                                               | 15       |
| The nightly job can't purge `input_text`: it runs as the read-only role                                                                                                                                                   | **Done:** a separate nightly maintenance job with a login in `fairshare_app`; account deletion clears the person's sentences at once                                                                                                                              | 15       |
| "Phase 2" means both post-MVP features and the Contracts phase                                                                                                                                                            | Post-MVP features are called **v1.1** in this repo                                                                                                                                                                                                                | —        |
| Library versions in the plan date from mid-2026                                                                                                                                                                           | Verified at install time; see "Version decisions"                                                                                                                                                                                                                 | 0        |

## Version decisions

- **Node 24 LTS** (`.nvmrc`).
- **TypeScript 6.0.x**, not 7: `typescript-eslint` supports TypeScript < 6.1. Revisit when it
  supports 7.
- **pnpm 10**, pinned through `packageManager`. Dependency install scripts are blocked except those
  listed in `onlyBuiltDependencies`.
- Local Postgres runs on host port **5433** to avoid clashing with a system Postgres on 5432.
- **Drizzle ORM 0.45.x / drizzle-kit 0.31.x**, pinned to patch updates: v1 is still a release
  candidate. Revisit when 1.0 is stable.
- **Better Auth 1.7.x** (1.7.21; 1.8 is in beta). Its CLI is now the `auth` package
  (`@better-auth/cli` is deprecated).
- **Web:** TanStack Router 1.170 (file routes, generated `routeTree.gen.ts`, committed), TanStack
  Query 5, Tailwind CSS 4, React Hook Form 7 with `@hookform/resolvers` 7 (zod 4 support),
  `radix-ui` 1.8, lucide-react 1.x. The shadcn/ui components are written in the repo by hand in
  shadcn's style: its CLI's `init` rewrites the stylesheet and installs its own versions, bypassing
  the catalog.
- **Playwright 1.65**, Chromium only for now (desktop and Pixel 7 sizes).
- **Mailpit 1.33**, pinned: the API sends through its HTTP send API and the e2e tests read its
  search API.
- **Sentry 11** (`@sentry/node`, `@sentry/react`). v11 replaced `sendDefaultPii` with
  `dataCollection`, which defaults to collecting request data; we switch it all off.
- **pino 10** for logs, **@hono/zod-validator 0.9** for request validation (supports zod 4).
- **aws4fetch 1.0.20** for the bills bucket: SigV4 on `fetch`, no dependencies, instead of the AWS
  SDK. Presigned PUTs sign `content-type` and `content-length` through its `AwsV4Signer`.
- **SeaweedFS 4.54** (`chrislusf/seaweedfs`), pinned, as the local and CI S3 stand-in for R2:
  MinIO's free image distribution changed in 2025.
