# Removal: typed entry ("Type it")

- **Date:** 2026-12-01
- **Status:** Done. Typed entry is gone from the web app, the API and core. Add expense and Home
  show what they did before it, keeping the Classic restyle that came after Phase 12. Nothing else
  behaves differently.
- **What was removed:**
  - Phase 12 (`74e666b`): the rule parser, the name resolver, the "Type it" bar, the name chips,
    the field highlights, Home's "Type an expense" bar and the handover from Home to the form.
  - Phase 15 (`1a2dfb7`): the model fallback, `POST /ai/parse-expense`.

## What changed

### Removed

- **Core:** `parse/rules.ts`, `parse/draft.ts`, `parse/amount.ts`, `resolve/resolve.ts` and
  `resolve/groups.ts`, with their tests and exports. `parse/photo.ts` (bills) stays.
- **API:**
  - the `/ai/parse-expense` route, its service, its prompt (`parse-expense.v1`), the evaluation
    harness with its recorded snapshot, and the `eval:parse` script;
  - the route's wiring in `compose.ts`, `app.ts`, `main.ts` and the test helpers;
  - its rate limit (10 a minute, 100 a day) and its row in the authorization matrix;
  - `privacy-notice.test.ts`, which checked the "Typed expenses" notice against the prompt.
- **API client:** `parseExpense`.
- **`GET /features`:** `typedAi` (`{ receipts }` only now). The web app never read it.
- **Web:**
  - `features/ai/`: the entry logic, the handover, Home's bar and the name chips;
  - from the expense form: the bar, its status line and "To check" list, the chips, the field
    highlights (and the rounded corners that only served them), sending `aiRequestId`, and the
    "Answer the questions about names" problem;
  - from the dialog: the handover, and the bar-sized row in `FormSkeleton`;
  - from Home: the bar, and the bar-sized row in `HomeSkeleton`;
  - `AmountInput`'s `highlighted` prop, which nothing passed any more;
  - `splitDraftFrom` is no longer exported (its only other user was typed entry);
  - the privacy notice's "Typed expenses" section, Groq and Cloudflare from its list of
    providers, and the account-deletion line about typed sentences.
- **e2e:**
  - `entry.spec.ts` (7 tests, in both layouts);
  - the local model stand-in (`scripts/llm-stub.ts`) and its wiring in `start-server.ts`;
  - `allowImportingTsExtensions`, which only that import needed.
- **Docs:**
  - the Phase 12 and 15 dev logs;
  - ARCHITECTURE's "Typed entry" and "The LLM path" sections, which are now "AI layer (not in
    use)";
  - the rate-limit row;
  - the README's status line.

### Kept, unused for now

These are the shared AI layer, kept for receipt scanning: its paused work in the stash builds on
it.

- **`apps/api/src/modules/ai/`:**
  - the provider interface and the OpenAI-compatible client, with its test;
  - the fake provider, which the stash's tests use;
  - `config.ts`, with its test;
  - in `service.ts`, the shared types and `AI_OFF`, plus `costOf` and `startOfUtcDay`, now
    exported as the stash expects;
  - in `repo.ts`, the `ai_requests` log queries.
- **The `AI_*` variables:** still checked at start when set.
- **The nightly maintenance job** that forgets `ai_requests.input_text` after 30 days. Sentences
  sent before today are still forgotten on time. Account deletion still clears a person's at once.
- **The ESLint boundary and `architecture.test.ts`** for the AI module.

### Kept because they predate Phase 12

- contracts' `ai.ts` and its committed JSON schema;
- the `ai_requests` table;
- `transactions.ai_request_id` and `source`, and `CreateExpense.aiRequestId`;
- the `AI_RATE_LIMITED` and `AI_UNAVAILABLE` codes. Their copy stays in `ERROR_COPY`, which must
  cover every code.

### Docs updated

- `ARCHITECTURE.md`: a plan-corrections row for the removal.
- `docs/operations.md`:
  - section 6 (maintenance) reworded;
  - section 7 is now "AI providers (not in use)". It isn't renumbered, so links to section 8 still
    work.
- `docs/deploy-staging.md`: the `AI_*` block is gone.
- `.env.example`: the AI block's header and comment.
- `docs/plans/receipt-scanning.md`: a note on what to revisit when it resumes.

## Decisions

1. **The shared AI layer stays** (your choice). The receipt-scanning stash imports it. Deleting it
   would mean rebuilding the layer later and resolving far more conflicts.
2. **The Phase 12 and 15 dev logs are deleted** (your choice). Older dev logs that mention typed
   entry in passing stay as history.
3. **Contracts' `ai.ts` stays as it is,** including Phase 15's small changes to `ParseResult`.
   - It predates Phase 12, and the stash edits it.
   - Rolling it back would only add conflicts.
   - It is types only: nothing at runtime uses it now.
4. **`typedAi` is removed from `GET /features`.** It described the removed feature. Bills read only
   `receipts`.
5. **The bar-sized skeleton rows are removed.** They were placeholders for the bar, added in the
   Classic restyle. `FormSkeleton` is shared with the edit page, which never had the bar.

## Verification

- **No leftovers:** a search for the feature's names (`Type it`, `parseExpense`, `parse-expense`,
  `typedAi`, `parseRules`, `resolveName`, `chooseGroup`, `applyEntry`, `settlePending`, `handoff`,
  `HomeEntry`, `ResolutionChips`, `readAmount`, `highlight(`, `llm-stub`, `eval:parse` and others)
  finds only the removal notes and contracts' `ai.ts`.
- **`pnpm check`:** format, lint and typecheck clean.
- **Tests, 1,546** (B3 had 1,805; 259 typed-entry tests went):

  | Package    | Tests |
  | ---------- | ----- |
  | core       | 269   |
  | contracts  | 295   |
  | web        | 187   |
  | db         | 120   |
  | api        | 607   |
  | api-client | 68    |

  Coverage thresholds were met.

  Two problems were found along the way. Neither comes from this change:
  - **The local SeaweedFS ran out of volume slots** (see below). The 3 storage tests failed until
    slots were freed; then the API passed 607 of 607.
  - **The balances load check** (p95 under 50 ms) measured 51.6 and 52.5 ms in full parallel runs
    on a loaded machine (load average 4.7). It passed alone, 11 of 11, and in the API run on its
    own.

- **End-to-end:** `pnpm build`, then `pnpm e2e`. **76 passed**: 90 before, less the 14 from
  `entry.spec.ts`. That covers both layouts, with the accessibility checks and no console or CSP
  errors. Playwright's browser had to be reinstalled first, as in B3.
- **Screens:** Add expense (empty and filled), Edit expense and Home were captured on desktop and
  Pixel 7. The form goes from "With you and:" straight to Description. Home goes from the overall
  card straight to the balances and groups. No gaps.

## Found: the local SeaweedFS fills up

The local container (`docker/seaweedfs/start.sh`) has 8 volume slots. Each test run creates
buckets, and each bucket takes slots that deleting it doesn't always give back. After a few full
runs, uploads fail with HTTP 500 ("Not enough data nodes found").

- **What was done this time:** with your go-ahead, the container's data volume was reset once.
  Leftover test and e2e collections were then deleted with `weed shell` (`collection.delete`).
- **The lasting fix:** give the server more slots (`-volume.max`) in `start.sh`, or have the
  storage tests share one bucket. It's outside this change, so it's left for you to decide.

## Next

- **You:** review, commit and push.
  - The `AI_*` variables in Railway can stay or go; nothing uses them.
  - The Groq and Cloudflare keys made for typed entry can be revoked.
- **When receipt scanning resumes:** reapplying the stash will conflict where it builds on what was
  removed:
  - `modules/ai/service.ts` and `repo.ts`;
  - `compose.ts` and `start-server.ts`;
  - the deleted `features/ai/entry.ts`, the prompt and the eval files.

  The plan's note lists what else to revisit.
