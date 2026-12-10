// What happens to bills when expenses change (docs/plans/bill-upload.md): attaching one when an
// expense is saved, marking bills for deletion in the transaction that decides it, and deleting
// their files from the bucket after that transaction commits. A nightly sweep (src/sweep-bills.ts,
// run by .github/workflows/nightly.yml) retries any deletion that didn't finish and clears uploads
// never attached. It isn't on a timer in the server: that would wake the database every few
// minutes and keep an idle server from sleeping.
//
// Deleting is two steps on purpose. The row is marked first, with the change that caused it, so
// from then on the file is never served and the decision can't be lost. The file is deleted after
// the commit, never before: a transaction that rolls back must not have deleted anything.

import type { RECEIPT_DELETED_REASONS } from '@fairshare/db';
import { receipts, type Db, type Tx } from '@fairshare/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors';
import { readJpeg } from '../../lib/jpeg';
import type { ObjectStore } from '../../lib/object-store';
import { netsForGroups } from '../balances/repo';
import { isGroupSettled } from '../groups/policies';

export type DeletedReason = (typeof RECEIPT_DELETED_REASONS)[number];

/** The bucket, and where to report a file that couldn't be deleted yet. */
export type BillStorage = { store: ObjectStore; log: Pick<Logger, 'warn' | 'error'> };

/** A bill not attached to anything yet. */
export const incomingKey = (receiptId: string) => `incoming/${receiptId}`;
/** A bill that's part of an expense, kept as long as the expense (and its group's balances). */
export const keptKey = (receiptId: string) => `kept/${receiptId}`;

/** An upload never attached is deleted after this long. */
export const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
/** The most rows one sweep handles of each kind; the next sweep does the rest. */
const SWEEP_BATCH = 200;
/** The most sweeps one nightly run makes, so a run always ends. */
export const MAX_SWEEPS = 50;

export const storageOff = () =>
  new AppError('STORAGE_UNAVAILABLE', 'Bills can’t be attached right now.');
const unavailable = () =>
  new AppError('RECEIPT_UNAVAILABLE', 'That bill can’t be attached to this expense.');

/** Does the file look like what it claims to be? A JPEG's frame header, or a PDF's signature. */
export function looksLike(contentType: string, bytes: Uint8Array): boolean {
  if (contentType === 'image/jpeg') return readJpeg(bytes) !== null;
  if (contentType === 'application/pdf') {
    return Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
  }
  return false;
}

/**
 * Attaches an uploaded bill to the expense being written in `tx`. It must be mine, uploaded in this
 * group, not attached, not deleted, and in the bucket with the type and size declared, and it must
 * look like a JPEG or a PDF. Its file is then copied to kept/, and the row (locked until `tx`
 * commits) points there.
 *
 * Returns what to do once `tx` has committed (delete the incoming copy), or if it doesn't (delete
 * the kept copy).
 */
export async function attachBill(
  tx: Tx,
  storage: BillStorage | null,
  { me, groupId, receiptId, now }: { me: string; groupId: string; receiptId: string; now: Date },
): Promise<{ committed: () => Promise<void>; rolledBack: () => Promise<void> }> {
  if (!storage) throw storageOff();
  const [row] = await tx.select().from(receipts).where(eq(receipts.id, receiptId)).for('update');
  if (
    !row ||
    row.uploadedBy !== me ||
    row.groupId !== groupId ||
    row.attachedAt !== null ||
    row.deleteRequestedAt !== null ||
    row.storageKey !== incomingKey(row.id)
  ) {
    throw unavailable();
  }
  const stored = await storage.store.head(row.storageKey);
  if (
    !stored ||
    stored.contentLength !== row.byteLength ||
    stored.contentType !== row.contentType
  ) {
    throw new AppError('RECEIPT_NOT_UPLOADED', 'The bill didn’t finish uploading.');
  }
  const bytes = await storage.store.get(row.storageKey);
  if (!bytes || !looksLike(row.contentType, bytes)) {
    throw new AppError('RECEIPT_FILE_INVALID', 'That file isn’t a readable photo or PDF.');
  }

  const kept = keptKey(row.id);
  await storage.store.copy(row.storageKey, kept);
  await tx
    .update(receipts)
    .set({ storageKey: kept, attachedAt: now })
    .where(eq(receipts.id, row.id));
  const incoming = row.storageKey;
  const quietly = (key: string) => () =>
    storage.store.delete(key).catch((err: unknown) => {
      // incoming/ has a lifecycle rule as a backstop (docs/operations.md); kept/ is logged.
      storage.log.warn({ err, key }, 'a bill’s spare copy couldn’t be deleted');
    });
  return { committed: quietly(incoming), rolledBack: quietly(kept) };
}

/**
 * Marks bills for deletion, in the transaction that decides it. Already-marked bills keep their
 * first reason. Returns the IDs to pass to deleteBillFiles once `tx` has committed.
 */
export async function markBillsDeleted(
  tx: Tx,
  receiptIds: string[],
  reason: DeletedReason,
  now: Date,
): Promise<string[]> {
  if (receiptIds.length === 0) return [];
  const marked = await tx
    .update(receipts)
    .set({ deleteRequestedAt: now, deletedReason: reason })
    .where(and(inArray(receipts.id, receiptIds), isNull(receipts.deleteRequestedAt)))
    .returning({ id: receipts.id });
  return marked.map((r) => r.id);
}

/**
 * Decision 6: once a recorded payment leaves every balance in the group at zero, every bill on the
 * group's expenses is deleted. Call it in the payment's transaction, after its rows are written.
 * Returns the IDs to delete once `tx` has committed.
 */
export async function markBillsIfSettled(tx: Tx, groupId: string, now: Date): Promise<string[]> {
  if (!isGroupSettled(await netsForGroups(tx, [groupId]))) return [];
  return markGroupBills(tx, groupId, 'group_settled', now);
}

/** Marks every bill on the group's expenses, deleted ones included (they're already marked). */
export async function markGroupBills(
  tx: Tx,
  groupId: string,
  reason: DeletedReason,
  now: Date,
): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE receipts r
    SET delete_requested_at = ${now}, deleted_reason = ${reason}
    FROM transactions t
    WHERE t.receipt_id = r.id AND t.group_id = ${groupId} AND r.delete_requested_at IS NULL
    RETURNING r.id`);
  return rows.map((r) => r.id);
}

/**
 * Marks uploads that were never attached, by their uploader or in a group: deleting an account
 * (decision 7: attached bills stay with the group) or a group.
 */
export async function markUnattachedUploads(
  tx: Tx,
  where: { uploadedBy: string } | { groupId: string },
  reason: DeletedReason,
  now: Date,
): Promise<string[]> {
  const marked = await tx
    .update(receipts)
    .set({ deleteRequestedAt: now, deletedReason: reason })
    .where(
      and(
        'uploadedBy' in where
          ? eq(receipts.uploadedBy, where.uploadedBy)
          : eq(receipts.groupId, where.groupId),
        isNull(receipts.attachedAt),
        isNull(receipts.deleteRequestedAt),
      ),
    )
    .returning({ id: receipts.id });
  return marked.map((r) => r.id);
}

/**
 * Deletes the files of bills marked for deletion, after the marking transaction committed. A file
 * that can't be deleted now is logged and left for the sweep; this never throws.
 */
export async function deleteBillFiles(
  db: Db,
  storage: BillStorage | null,
  receiptIds: string[],
): Promise<number> {
  if (!storage || receiptIds.length === 0) return 0;
  let rows: { id: string; storageKey: string | null }[];
  try {
    rows = await db
      .select({ id: receipts.id, storageKey: receipts.storageKey })
      .from(receipts)
      .where(
        and(
          inArray(receipts.id, receiptIds),
          sql`${receipts.deleteRequestedAt} IS NOT NULL`,
          isNull(receipts.fileDeletedAt),
        ),
      );
  } catch (err) {
    storage.log.warn({ err }, 'bills’ files couldn’t be deleted yet; the sweep will retry');
    return 0;
  }
  let deleted = 0;
  for (const { id, storageKey } of rows) {
    try {
      if (storageKey) await storage.store.delete(storageKey);
      await db
        .update(receipts)
        .set({ storageKey: null, fileDeletedAt: new Date() })
        .where(and(eq(receipts.id, id), isNull(receipts.fileDeletedAt)));
      deleted++;
    } catch (err) {
      storage.log.warn({ err, receiptId: id }, 'a bill’s file couldn’t be deleted yet; will retry');
    }
  }
  return deleted;
}

/**
 * One sweep: marks uploads never attached within a day as abandoned, then deletes every file whose
 * deletion was decided and not done, at most `batch` of each. Idempotent. Returns counts only:
 * `failed` is the files it tried to delete and couldn't (each logged).
 */
export async function sweepBills(
  db: Db,
  storage: BillStorage,
  now = new Date(),
  batch = SWEEP_BATCH,
): Promise<{ abandoned: number; deleted: number; failed: number }> {
  const before = new Date(now.getTime() - ABANDONED_AFTER_MS);
  const { rows: abandoned } = await db.execute<{ id: string }>(sql`
    UPDATE receipts SET delete_requested_at = ${now}, deleted_reason = 'abandoned'
    WHERE id IN (
      SELECT id FROM receipts
      WHERE attached_at IS NULL AND delete_requested_at IS NULL AND created_at < ${before}
      ORDER BY created_at
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id`);
  const pending = await db
    .select({ id: receipts.id })
    .from(receipts)
    .where(and(sql`${receipts.deleteRequestedAt} IS NOT NULL`, isNull(receipts.fileDeletedAt)))
    .orderBy(receipts.deleteRequestedAt)
    .limit(batch);
  const deleted = await deleteBillFiles(
    db,
    storage,
    pending.map((r) => r.id),
  );
  return { abandoned: abandoned.length, deleted, failed: pending.length - deleted };
}

/**
 * Sweeps until one finds less than a full batch of both kinds, so a nightly run finishes everything
 * pending. A file that can't be deleted ends the run at once, rather than retrying a bucket that's
 * down; the next night tries again. Returns counts only.
 */
export async function sweepAllBills(
  db: Db,
  storage: BillStorage,
  { now = new Date(), batch = SWEEP_BATCH, maxSweeps = MAX_SWEEPS } = {},
): Promise<{ abandoned: number; deleted: number; failed: number; sweeps: number }> {
  const total = { abandoned: 0, deleted: 0, failed: 0, sweeps: 0 };
  while (total.sweeps < maxSweeps) {
    const counts = await sweepBills(db, storage, now, batch);
    total.abandoned += counts.abandoned;
    total.deleted += counts.deleted;
    total.failed += counts.failed;
    total.sweeps++;
    if (counts.failed > 0) break;
    if (counts.abandoned < batch && counts.deleted < batch) break;
  }
  return total;
}
