// Bills on the server (docs/plans/bill-upload.md): start an upload and get a URL for it, serve a
// bill's file to whoever may see it, and discard an upload that won't be used. Attaching a bill to
// an expense, and deleting bills, happen with the expense's own writes (bills.ts).

import type {
  CreateReceiptRequest,
  CreateReceiptResponse,
  Features,
  TransactionReceipt,
} from '@fairshare/contracts';
import { findPgError, receipts, withTx, type Db } from '@fairshare/db';
import { eq, sql } from 'drizzle-orm';
import { AppError } from '../../http/errors';
import { stripMetadata } from '../../lib/jpeg';
import type { RateLimiter } from '../../lib/rate-limit';
import * as groupsRepo from '../groups/repo';
import type { Membership } from '../groups/service';
import {
  deleteBillFiles,
  incomingKey,
  markBillsDeleted,
  storageOff,
  type BillStorage,
} from './bills';

/** How long an upload URL works. */
export const UPLOAD_URL_SECONDS = 5 * 60;

/** 429 RATE_LIMITED for starting uploads, with the seconds the route sends as Retry-After. */
export class ReceiptsRateLimited extends AppError {
  constructor(readonly retryAfterSeconds: number) {
    super('RATE_LIMITED', 'That’s a lot of bills at once. Try again in a minute.');
  }
}

const notFound = () => new AppError('NOT_FOUND', 'This bill doesn’t exist, or isn’t yours to see.');

type ReceiptRow = typeof receipts.$inferSelect;

/** A bill as an expense or a create answer shows it. */
export function receiptSummary(row: ReceiptRow): TransactionReceipt {
  return {
    id: row.id,
    contentType: row.contentType,
    byteLength: row.byteLength,
    fileName: row.fileName,
    deletedReason: row.deletedReason,
  };
}

export type ReceiptsService = ReturnType<typeof createReceiptsService>;

export function createReceiptsService(
  db: Db,
  storage: BillStorage | null,
  deps: { limiter: RateLimiter; typedAi: boolean; clock?: () => Date },
) {
  const clock = deps.clock ?? (() => new Date());

  const find = async (id: string) =>
    (await db.select().from(receipts).where(eq(receipts.id, id.toLowerCase())))[0];

  /** The group of the expense the bill is attached to, if it is. */
  async function attachedTo(id: string): Promise<string | null> {
    const { rows } = await db.execute<{ group_id: string }>(
      sql`SELECT group_id FROM transactions WHERE receipt_id = ${id}`,
    );
    return rows[0]?.group_id ?? null;
  }

  return {
    /** GET /features: what the app may offer. */
    features(): Features {
      return { receipts: storage !== null, typedAi: deps.typedAi };
    },

    /**
     * POST /groups/:groupId/receipts: a bill waiting for its file, and a URL to upload it to, good
     * for 5 minutes. The ID is the device's: a retry with the same body is the same bill (200), with
     * a fresh URL until it's attached.
     */
    async create(
      me: string,
      membership: Membership,
      input: CreateReceiptRequest,
    ): Promise<{ response: CreateReceiptResponse; created: boolean }> {
      if (!storage) throw storageOff();
      const id = input.id.toLowerCase();
      const fileName = input.contentType === 'application/pdf' ? (input.fileName ?? null) : null;
      const answer = async (row: ReceiptRow, created: boolean) => {
        const open = row.attachedAt === null && row.deleteRequestedAt === null;
        const upload = open
          ? await storage.store.presignPut({
              key: incomingKey(row.id),
              contentType: row.contentType,
              contentLength: row.byteLength,
              expiresInSeconds: UPLOAD_URL_SECONDS,
              now: clock(),
            })
          : null;
        return {
          response: {
            receipt: receiptSummary(row),
            upload: upload && { ...upload, expiresAt: upload.expiresAt.toISOString() },
          },
          created,
        };
      };
      const replay = async () => {
        const row = await find(id);
        const same =
          row &&
          row.uploadedBy === me &&
          row.groupId === membership.groupId &&
          row.contentType === input.contentType &&
          row.byteLength === input.byteLength &&
          row.fileName === fileName;
        if (!same) throw new AppError('ID_CONFLICT', 'Another bill already has this ID.');
        return answer(row, false);
      };
      if (await find(id)) return replay();

      const minute = deps.limiter.consume(me);
      if (!minute.allowed) throw new ReceiptsRateLimited(minute.retryAfterSeconds);
      let row: ReceiptRow;
      try {
        [row] = (await db
          .insert(receipts)
          .values({
            id,
            groupId: membership.groupId,
            uploadedBy: me,
            contentType: input.contentType,
            byteLength: input.byteLength,
            fileName,
            storageKey: incomingKey(id),
          })
          .returning()) as [ReceiptRow];
      } catch (error) {
        // The same new ID twice at once: the loser hits the primary key.
        if (findPgError(error)?.code === '23505') return replay();
        throw error;
      }
      return answer(row, true);
    },

    /**
     * GET /receipts/:id/file. Its uploader may see a bill until it's attached; then everyone active
     * in the expense's group may. A photo is served without metadata. 404 once the bill is deleted.
     */
    async file(
      me: string,
      id: string,
    ): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string; fileName: string | null }> {
      const row = await find(id);
      if (!row) throw notFound();
      const group = await attachedTo(row.id);
      if (group === null) {
        if (row.uploadedBy !== me) throw notFound();
      } else if (!(await groupsRepo.findActiveMembership(db, group, me))) {
        throw notFound();
      }
      if (row.deleteRequestedAt !== null || !row.storageKey || !storage) {
        throw new AppError('NOT_FOUND', 'This bill was deleted.');
      }
      const bytes = await storage.store.get(row.storageKey);
      if (!bytes) throw new AppError('NOT_FOUND', 'This bill was deleted.');
      return {
        bytes: row.contentType === 'image/jpeg' ? stripMetadata(bytes) : new Uint8Array(bytes),
        contentType: row.contentType,
        fileName: row.fileName,
      };
    },

    /**
     * DELETE /receipts/:id: drops an upload that won't be used, and its file now. Already gone:
     * nothing to do. Attached to an expense: RECEIPT_UNAVAILABLE (remove it from the expense).
     */
    async discard(me: string, id: string): Promise<void> {
      const row = await find(id);
      if (!row || row.uploadedBy !== me) throw notFound();
      const marked = await withTx(db, async (tx) => {
        const [locked] = await tx
          .select()
          .from(receipts)
          .where(eq(receipts.id, row.id))
          .for('update');
        if (locked!.attachedAt !== null) {
          throw new AppError(
            'RECEIPT_UNAVAILABLE',
            'This bill is part of an expense. Remove it from the expense instead.',
          );
        }
        return markBillsDeleted(tx, [row.id], 'discarded', clock());
      });
      await deleteBillFiles(db, storage, marked);
    },
  };
}
