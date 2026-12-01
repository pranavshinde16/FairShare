import {
  latestOccurredOn,
  SETTLEMENT_DESCRIPTION,
  UpdateExpense,
  UpdateSettlement,
  type CreateExpense,
  type CreateSettlement,
  type DeletedTransaction,
  type Transaction,
  type TransactionHistory,
  type TransactionListQuery,
  type TransactionPage,
  type TransactionReceipt,
  type UserRef,
} from '@fairshare/contracts';
import {
  assertTransactionInvariants,
  canonicalSnapshot,
  computeShares,
  sameSplitInput,
  DomainError,
  settlementLines,
  validatePayers,
  type Line,
  type SplitInput,
  type TransactionSnapshot,
} from '@fairshare/core';
import { aiRequests, findPgError, receipts, withTx, type Db, type Tx } from '@fairshare/db';
import { and, eq, inArray } from 'drizzle-orm';
import { AppError } from '../../http/errors';
import { parseBody } from '../../http/validate';
import { presentEntries } from '../activity/present';
import { recordActivity } from '../activity/record';
import * as activityRepo from '../activity/repo';
import * as groupsRepo from '../groups/repo';
import { invalid, type Membership } from '../groups/service';
import {
  attachBill,
  deleteBillFiles,
  markBillsDeleted,
  markBillsIfSettled,
  type BillStorage,
} from '../receipts/bills';
import * as repo from './repo';

export type TransactionsService = ReturnType<typeof createTransactionsService>;

/**
 * A transaction ready to write: its snapshot (Blueprint 4.9) and payer and share rows. An expense's
 * shares are computed exactly as the browser's preview does (seed = its ID).
 */
type Prepared = {
  snapshot: TransactionSnapshot;
  lines: repo.TransactionLines;
};

type TransactionType = repo.TransactionRow['type'];

/** What the person-facing messages call each type. */
const NOUN: Record<TransactionType, string> = { expense: 'expense', settlement: 'payment' };

const NOT_FOUND_MESSAGE = 'This doesn’t exist, or you’re not in its group.';

/** What a write leaves to do once its transaction has committed, or if it didn't. */
type AfterCommit = {
  deleteFiles: string[];
  committed: (() => Promise<void>)[];
  rolledBack: (() => Promise<void>)[];
};
const afterCommit = (): AfterCommit => ({ deleteFiles: [], committed: [], rolledBack: [] });

/**
 * `clock` is injectable so tests can pin "today" (the latest allowed date is today + 365 days).
 * `bills` is the bucket for expenses' bills, null when bills are off.
 */
export function createTransactionsService(
  db: Db,
  clock: () => Date = () => new Date(),
  bills: BillStorage | null = null,
) {
  /** Runs a write's follow-ups: its bills' files deleted, spare copies cleared. Never throws. */
  async function settle(after: AfterCommit, ok: boolean) {
    if (!ok) {
      for (const undo of after.rolledBack) await undo();
      return;
    }
    for (const done of after.committed) await done();
    await deleteBillFiles(db, bills, after.deleteFiles);
  }

  /** The transaction, if the caller is an active member of its (live) group; otherwise 404. */
  async function access(handle: Db | Tx, me: string, id: string) {
    const row = await repo.findTransaction(handle, id);
    const membership = row && (await groupsRepo.findActiveMembership(handle, row.groupId, me));
    if (!row || !membership) throw new AppError('NOT_FOUND', NOT_FOUND_MESSAGE);
    return { row, group: membership.group };
  }

  /** Full API shapes for rows, with their lines and the people they mention. */
  async function present(rows: repo.TransactionRow[], me: string): Promise<Transaction[]> {
    const lines = await repo.linesFor(
      db,
      rows.map((r) => r.id),
    );
    const ids = rows.flatMap((r) => [r.createdBy, ...(r.updatedBy ? [r.updatedBy] : [])]);
    const people = await repo.people(db, ids);
    const receiptIds = rows.flatMap((r) => (r.receiptId ? [r.receiptId] : []));
    const receiptRows = new Map(
      receiptIds.length === 0
        ? []
        : (
            await db
              .select({
                id: receipts.id,
                contentType: receipts.contentType,
                byteLength: receipts.byteLength,
                fileName: receipts.fileName,
                deletedReason: receipts.deletedReason,
              })
              .from(receipts)
              .where(inArray(receipts.id, receiptIds))
          ).map((r) => [r.id, r] as const),
    );
    return rows.map((row) =>
      toTransaction(
        row,
        lines.get(row.id)!,
        people,
        me,
        row.receiptId ? (receiptRows.get(row.receiptId) ?? null) : null,
      ),
    );
  }

  async function one(id: string, me: string): Promise<Transaction> {
    const row = await repo.findTransaction(db, id);
    return (await present([row!], me))[0]!;
  }

  /**
   * Checks a transaction against its group, holding the group still meanwhile: the group's
   * currency, the date, and that everyone it names is an active member (I8).
   */
  async function checkAgainstGroup(
    tx: Tx,
    groupId: string,
    type: TransactionType,
    input: { currency: string; occurredOn: string; people: string[] },
  ): Promise<void> {
    const group = await repo.shareLockGroup(tx, groupId);
    if (input.currency !== group!.currency) {
      throw new AppError('CURRENCY_MISMATCH', `Use the group’s currency, ${group!.currency}.`, {
        expected: group!.currency,
        actual: input.currency,
      });
    }
    if (input.occurredOn > latestOccurredOn(isoDate(clock()))) {
      throw invalid(['occurredOn'], 'That date is too far in the future.');
    }
    const states = await repo.memberStates(tx, groupId);
    for (const userId of input.people) {
      const active = states.get(userId.toLowerCase());
      if (active === undefined) {
        throw new AppError('NOT_A_MEMBER', `Everyone in the ${NOUN[type]} must be in the group.`, {
          userId,
        });
      }
      if (!active) {
        throw new AppError('MEMBER_INACTIVE', `Someone in the ${NOUN[type]} has left the group.`, {
          userId,
        });
      }
    }
  }

  async function prepareExpenseForGroup(
    tx: Tx,
    id: string,
    groupId: string,
    input: UpdateExpense,
    stored?: StoredSplit,
    receiptId: string | null = null,
  ) {
    await checkAgainstGroup(tx, groupId, 'expense', { ...input, people: peopleIn(input) });
    return prepareExpense(id, input, stored, receiptId);
  }

  async function prepareSettlementForGroup(
    tx: Tx,
    id: string,
    groupId: string,
    input: UpdateSettlement,
  ) {
    // From = to is SETTLEMENT_SAME_USER whether or not they're members, so check that first.
    const prepared = prepareSettlement(id, input);
    await checkAgainstGroup(tx, groupId, 'settlement', {
      ...input,
      people: [input.fromUserId, input.toUserId],
    });
    return prepared;
  }

  /**
   * Inserts a new transaction and its "created" activity entry. The ID is the client's: a retry of
   * the same transaction by the same person returns the stored one (created: false); anything else
   * with that ID is ID_CONFLICT (C6).
   */
  async function create(
    me: string,
    groupId: string,
    id: string,
    type: TransactionType,
    write: (tx: Tx) => Promise<{ prepared: Prepared; extra?: Partial<repo.NewTransactionRow> }>,
    isReplay: (stored: TransactionSnapshot) => boolean,
    /** In the same transaction, once the rows and activity are written. */
    after?: (tx: Tx) => Promise<void>,
  ): Promise<{ transaction: Transaction; created: boolean }> {
    const replay = async () => {
      const existing = await repo.findTransaction(db, id);
      if (
        existing &&
        existing.createdBy === me &&
        existing.groupId === groupId &&
        existing.type === type &&
        isReplay(snapshotOf(existing, (await repo.linesFor(db, [id])).get(id)!))
      ) {
        return { transaction: await one(id, me), created: false };
      }
      throw new AppError('ID_CONFLICT', `Another ${NOUN[type]} already has this ID.`);
    };
    if (await repo.findTransaction(db, id)) return replay();

    try {
      await withTx(db, async (tx) => {
        const { prepared, extra } = await write(tx);
        await repo.insertTransaction(
          tx,
          { id, groupId, type, ...columnsOf(prepared.snapshot), ...extra, createdBy: me },
          prepared.lines,
        );
        await recordActivity(tx, {
          groupId,
          actorId: me,
          verb: 'transaction.created',
          entityType: 'transaction',
          entityId: id,
          after: prepared.snapshot,
        });
        await after?.(tx);
      });
    } catch (error) {
      // Two requests with the same new ID at once: the loser hits the primary key.
      if (findPgError(error)?.code === '23505') return replay();
      throw error;
    }
    return { transaction: await one(id, me), created: true };
  }

  /**
   * Replaces a transaction with a new version of the same type. A stale version is
   * VERSION_CONFLICT with the current one, so the UI can reload; an unchanged body is a no-op.
   */
  async function edit(
    me: string,
    id: string,
    ifMatch: number,
    prepare: (tx: Tx, row: repo.TransactionRow, lines: repo.TransactionLines) => Promise<Prepared>,
    /** In the same transaction, once a real change is written (not for a no-op). */
    afterWrite?: (tx: Tx) => Promise<void>,
  ): Promise<Transaction> {
    await withTx(db, async (tx) => {
      const row = await lockedForWrite(tx, me, id, ifMatch);
      if (row.deletedAt) {
        throw new AppError(
          'TRANSACTION_DELETED',
          `This ${NOUN[row.type]} was deleted. Restore it first.`,
        );
      }
      const lines = (await repo.linesFor(tx, [row.id])).get(row.id)!;
      const after = await prepare(tx, row, lines);
      const before = snapshotOf(row, lines);
      if (sameSnapshot(before, after.snapshot)) return;

      await repo.replaceLines(tx, row.id, after.lines);
      await repo.saveEdit(tx, row.id, columnsOf(after.snapshot), row.version + 1, me);
      await recordActivity(tx, {
        groupId: row.groupId,
        actorId: me,
        verb: 'transaction.updated',
        entityType: 'transaction',
        entityId: row.id,
        before,
        after: after.snapshot,
      });
      await afterWrite?.(tx);
    });
    return one(id.toLowerCase(), me);
  }

  async function checkAiRequest(tx: Tx, me: string, aiRequestId: number | undefined) {
    if (aiRequestId === undefined) return;
    const [row] = await tx
      .select({ id: aiRequests.id })
      .from(aiRequests)
      .where(and(eq(aiRequests.id, aiRequestId), eq(aiRequests.userId, me)));
    if (!row) throw invalid(['aiRequestId'], 'Unknown AI request');
  }

  return {
    /**
     * POST /groups/:groupId/expenses. The ID is the client's: a retry of the same expense by the
     * same person returns the stored one (200); anything else with that ID is ID_CONFLICT (C6).
     */
    async createExpense(
      me: string,
      membership: Membership,
      input: CreateExpense,
    ): Promise<{ transaction: Transaction; created: boolean }> {
      const id = input.id.toLowerCase();
      const receiptId = input.receiptId?.toLowerCase() ?? null;
      const after = afterCommit();
      let result: { transaction: Transaction; created: boolean } | undefined;
      try {
        result = await create(
          me,
          membership.groupId,
          id,
          'expense',
          async (tx) => {
            await checkAiRequest(tx, me, input.aiRequestId);
            const prepared = await prepareExpenseForGroup(
              tx,
              id,
              membership.groupId,
              input,
              undefined,
              receiptId,
            );
            if (receiptId) {
              const attached = await attachBill(tx, bills, {
                me,
                groupId: membership.groupId,
                receiptId,
                now: clock(),
              });
              after.committed.push(attached.committed);
              after.rolledBack.push(attached.rolledBack);
            }
            return {
              prepared,
              extra: {
                source: input.aiRequestId === undefined ? 'manual' : 'ai_text',
                aiRequestId: input.aiRequestId ?? null,
              },
            };
          },
          (stored) => sameAs(stored, () => prepareExpense(id, input, undefined, receiptId)),
        );
        return result;
      } finally {
        // A replay, or a concurrent create that won, wrote nothing here.
        await settle(after, result?.created === true);
      }
    },

    /**
     * POST /groups/:groupId/settlements (Blueprint 4.8): "from paid to". Any member may record a
     * payment between any two members. Paying more than is owed is allowed (the UI asks first);
     * the balance then simply flips direction.
     */
    async createSettlement(
      me: string,
      membership: Membership,
      input: CreateSettlement,
    ): Promise<{ transaction: Transaction; created: boolean }> {
      const id = input.id.toLowerCase();
      // A payment that settles the group deletes its bills (decision 6).
      const deleteFiles: string[] = [];
      return create(
        me,
        membership.groupId,
        id,
        'settlement',
        async (tx) => ({
          prepared: await prepareSettlementForGroup(tx, id, membership.groupId, input),
        }),
        (stored) => sameAs(stored, () => prepareSettlement(id, input)),
        async (tx) => {
          deleteFiles.push(...(await markBillsIfSettled(tx, membership.groupId, clock())));
        },
      ).finally(() => deleteBillFiles(db, bills, deleteFiles));
    },

    /** GET /transactions/:id, deleted ones included (so they can be restored). */
    async getTransaction(me: string, id: string): Promise<Transaction> {
      const { row } = await access(db, me, id);
      return (await present([row], me))[0]!;
    },

    /** GET /groups/:groupId/transactions: newest first, keyset-paginated. */
    async listTransactions(
      me: string,
      membership: Membership,
      query: TransactionListQuery,
    ): Promise<TransactionPage> {
      const rows = await repo.listTransactions(db, membership.groupId, {
        after: query.cursor ? decodeCursor(query.cursor) : undefined,
        limit: query.limit,
        q: query.q,
        person: query.person,
        type: query.type,
        from: query.from,
        to: query.to,
        includeDeleted: query.includeDeleted ?? false,
      });
      const pageRows = rows.slice(0, query.limit);
      const last = pageRows.at(-1);
      return {
        items: await present(pageRows, me),
        nextCursor: rows.length > query.limit && last ? encodeCursor(last) : null,
      };
    },

    /**
     * PUT /transactions/:id with If-Match. The body is the full new version in the shape of the
     * stored transaction's type: an expense without its id (UpdateExpense), or a settlement
     * without its id (UpdateSettlement). A transaction never changes type. Access is checked
     * first, so a stranger gets 404 whatever they send.
     */
    async updateTransaction(
      me: string,
      id: string,
      ifMatch: number,
      body: unknown,
    ): Promise<Transaction> {
      const { row } = await access(db, me, id.toLowerCase());
      if (row.type === 'settlement') {
        const input = parseBody(UpdateSettlement, body);
        const deleteFiles: string[] = [];
        return edit(
          me,
          id,
          ifMatch,
          (tx, locked) => prepareSettlementForGroup(tx, locked.id, locked.groupId, input),
          async (tx) => {
            deleteFiles.push(...(await markBillsIfSettled(tx, row.groupId, clock())));
          },
        ).finally(() => deleteBillFiles(db, bills, deleteFiles));
      }
      const input = parseBody(UpdateExpense, body);
      const after = afterCommit();
      let ok = false;
      try {
        const saved = await edit(me, id, ifMatch, async (tx, locked, lines) => {
          await checkAiRequest(tx, me, input.aiRequestId);
          // Its bill: left out keeps it, null removes it, another ID attaches or replaces.
          const current = locked.receiptId;
          const wanted =
            input.receiptId === undefined ? current : (input.receiptId?.toLowerCase() ?? null);
          if (wanted !== current) {
            if (wanted) {
              const attached = await attachBill(tx, bills, {
                me,
                groupId: locked.groupId,
                receiptId: wanted,
                now: clock(),
              });
              after.committed.push(attached.committed);
              after.rolledBack.push(attached.rolledBack);
            }
            if (current) {
              const reason = wanted ? 'replaced' : 'removed';
              after.deleteFiles.push(...(await markBillsDeleted(tx, [current], reason, clock())));
            }
          }
          return prepareExpenseForGroup(
            tx,
            locked.id,
            locked.groupId,
            input,
            {
              amount: locked.amount,
              splitInput: locked.splitInput as SplitInput | null,
              shares: lines.shares,
            },
            wanted,
          );
        });
        ok = true;
        return saved;
      } finally {
        await settle(after, ok);
      }
    },

    /** DELETE /transactions/:id with If-Match: a soft delete; balances drop it at once. */
    async deleteTransaction(me: string, id: string, ifMatch: number): Promise<DeletedTransaction> {
      // Deleting an expense deletes its bill for good (decision 5); restoring doesn't bring it back.
      const deleteFiles: string[] = [];
      const deleted = await withTx(db, async (tx) => {
        const row = await lockedForWrite(tx, me, id, ifMatch);
        if (row.deletedAt) {
          return { id: row.id, version: row.version, deletedAt: row.deletedAt.toISOString() };
        }
        const lines = (await repo.linesFor(tx, [row.id])).get(row.id)!;
        if (row.receiptId) {
          deleteFiles.push(
            ...(await markBillsDeleted(tx, [row.receiptId], 'expense_deleted', clock())),
          );
        }
        const deleted = await repo.softDelete(tx, row.id, row.version + 1, me);
        await recordActivity(tx, {
          groupId: row.groupId,
          actorId: me,
          verb: 'transaction.deleted',
          entityType: 'transaction',
          entityId: row.id,
          before: snapshotOf(row, lines),
        });
        return {
          id: deleted.id,
          version: deleted.version,
          deletedAt: deleted.deletedAt!.toISOString(),
        };
      });
      await deleteBillFiles(db, bills, deleteFiles);
      return deleted;
    },

    /**
     * POST /transactions/:id/restore with If-Match. Only while everyone in it is still an active
     * member (MEMBER_INACTIVE otherwise): the ledger can't hold debts for people who left.
     */
    async restoreTransaction(me: string, id: string, ifMatch: number): Promise<Transaction> {
      // A restored payment can settle the group too (decision 6).
      const deleteFiles: string[] = [];
      await withTx(db, async (tx) => {
        const row = await lockedForWrite(tx, me, id, ifMatch);
        if (!row.deletedAt) return;
        await repo.shareLockGroup(tx, row.groupId);
        const lines = (await repo.linesFor(tx, [row.id])).get(row.id)!;
        const states = await repo.memberStates(tx, row.groupId);
        for (const { userId } of [...lines.payers, ...lines.shares]) {
          if (states.get(userId) !== true) {
            throw new AppError(
              'MEMBER_INACTIVE',
              `Someone in this ${NOUN[row.type]} has left the group, so it can’t be restored.`,
              { userId },
            );
          }
        }
        await repo.undelete(tx, row.id, row.version + 1);
        await recordActivity(tx, {
          groupId: row.groupId,
          actorId: me,
          verb: 'transaction.restored',
          entityType: 'transaction',
          entityId: row.id,
          after: snapshotOf(row, lines),
        });
        if (row.type === 'settlement') {
          deleteFiles.push(...(await markBillsIfSettled(tx, row.groupId, clock())));
        }
      });
      await deleteBillFiles(db, bills, deleteFiles);
      return one(id.toLowerCase(), me);
    },

    /**
     * GET /transactions/:id/history: every recorded change, oldest first, with claimed
     * placeholders shown as whoever claimed them.
     */
    async history(me: string, id: string): Promise<TransactionHistory> {
      const { row } = await access(db, me, id);
      const { items } = await presentEntries(
        db,
        await activityRepo.transactionHistory(db, row.id),
        me,
      );
      return { items };
    },
  };

  /** Locks the row for a write, after checking access and the If-Match version. */
  async function lockedForWrite(tx: Tx, me: string, id: string, ifMatch: number) {
    const row = await repo.lockTransaction(tx, id.toLowerCase());
    if (!row || !(await groupsRepo.findActiveMembership(tx, row.groupId, me))) {
      throw new AppError('NOT_FOUND', NOT_FOUND_MESSAGE);
    }
    if (row.version !== ifMatch) {
      throw new AppError(
        'VERSION_CONFLICT',
        `Someone changed this ${NOUN[row.type]} in the meantime.`,
        { currentVersion: row.version },
      );
    }
    return row;
  }
}

/** An expense's stored amount, split input and shares, for an edit to compare against. */
export type StoredSplit = { amount: number; splitInput: SplitInput | null; shares: Line[] };

/**
 * Core's checks and computation: payers, shares (seeded by the ID), invariants. No database.
 *
 * An edit that leaves the amount and split input as stored keeps the stored shares instead of
 * recomputing them. Normally they're identical (I5); they can differ by a paisa after a
 * placeholder is claimed, since the claimer's ID can sort differently and rounding ties go by
 * position. Keeping them makes an unchanged edit a no-op and never moves money silently.
 */
export function prepareExpense(
  id: string,
  input: Omit<UpdateExpense, 'receiptId'>,
  stored?: StoredSplit,
  receiptId: string | null = null,
): Prepared {
  const payers = validatePayers(input.amount, input.payers.map(lower));
  const split = lowerSplit(input.split);
  const computed = computeShares(input.amount, split, id);
  const unchanged =
    stored !== undefined &&
    stored.splitInput !== null &&
    stored.amount === input.amount &&
    sameSplitInput(split, stored.splitInput);
  const shares = unchanged ? stored.shares : computed;
  assertTransactionInvariants({
    id,
    type: 'expense',
    currency: input.currency,
    amount: input.amount,
    payers,
    shares,
  });
  const snapshot = canonicalSnapshot({
    description: input.description,
    amount: input.amount,
    currency: input.currency,
    occurredOn: input.occurredOn,
    notes: input.notes ? input.notes : null,
    splitMethod: split.method,
    splitInput: split,
    payers,
    shares,
    receiptId,
  });
  return { snapshot, lines: { payers: snapshot.payers, shares: snapshot.shares } };
}

/**
 * A settlement as a transaction (Blueprint 4.8): one payer (from) and one share (to) for the same
 * amount, a fixed description, and how it was paid. Core rejects paying yourself.
 */
export function prepareSettlement(id: string, input: UpdateSettlement): Prepared {
  const { payers, shares } = settlementLines({
    fromUserId: input.fromUserId.toLowerCase(),
    toUserId: input.toUserId.toLowerCase(),
    amount: input.amount,
  });
  assertTransactionInvariants({
    id,
    type: 'settlement',
    currency: input.currency,
    amount: input.amount,
    payers,
    shares,
  });
  const snapshot = canonicalSnapshot({
    description: SETTLEMENT_DESCRIPTION,
    amount: input.amount,
    currency: input.currency,
    occurredOn: input.occurredOn,
    notes: input.note ? input.note : null,
    splitMethod: null,
    splitInput: null,
    payers,
    shares,
    paymentMethod: input.method,
    paymentRef: input.reference ?? null,
  });
  return { snapshot, lines: { payers, shares } };
}

/** Whether a stored snapshot is exactly what a request would create (an idempotent replay). */
function sameAs(stored: TransactionSnapshot, prepare: () => Prepared): boolean {
  let requested: Prepared;
  try {
    requested = prepare();
  } catch (error) {
    if (error instanceof DomainError) return false; // a body that couldn't be the same transaction
    throw error;
  }
  return sameSnapshot(stored, requested.snapshot);
}

const sameSnapshot = (a: TransactionSnapshot, b: TransactionSnapshot) =>
  JSON.stringify(canonicalSnapshot(a)) === JSON.stringify(canonicalSnapshot(b));

/** The snapshot of a stored row (Blueprint 4.9 format). */
export function snapshotOf(
  row: repo.TransactionRow,
  lines: repo.TransactionLines,
): TransactionSnapshot {
  return canonicalSnapshot({
    description: row.description,
    amount: row.amount,
    currency: row.currency,
    occurredOn: row.occurredOn,
    notes: row.notes,
    splitMethod: row.splitMethod,
    splitInput: row.splitInput as SplitInput | null,
    payers: lines.payers,
    shares: lines.shares,
    ...(row.type === 'settlement'
      ? { paymentMethod: row.paymentMethod!, paymentRef: row.paymentRef }
      : { receiptId: row.receiptId }),
  });
}

const columnsOf = (s: TransactionSnapshot) => ({
  description: s.description,
  notes: s.notes,
  currency: s.currency,
  amount: s.amount,
  occurredOn: s.occurredOn,
  splitMethod: s.splitMethod,
  splitInput: s.splitInput,
  paymentMethod: s.paymentMethod ?? null,
  paymentRef: s.paymentRef ?? null,
  receiptId: s.receiptId ?? null,
});

function toTransaction(
  row: repo.TransactionRow,
  lines: repo.TransactionLines,
  people: Map<string, repo.PersonRow>,
  me: string,
  receipt: TransactionReceipt | null,
): Transaction {
  const sum = (list: { userId: string; amount: number }[]) =>
    list.filter((l) => l.userId === me).reduce((total, l) => total + l.amount, 0);
  const common = {
    id: row.id,
    groupId: row.groupId,
    description: row.description,
    notes: row.notes,
    amount: row.amount,
    currency: row.currency,
    occurredOn: row.occurredOn,
    createdBy: toUserRef(people.get(row.createdBy)!),
    updatedBy: row.updatedBy ? toUserRef(people.get(row.updatedBy)!) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    version: row.version,
    myNet: sum(lines.payers) - sum(lines.shares),
  };
  if (row.type === 'settlement') {
    return {
      ...common,
      type: 'settlement',
      splitMethod: null,
      splitInput: null,
      payers: [lines.payers[0]!],
      shares: [lines.shares[0]!],
      paymentMethod: row.paymentMethod!,
      paymentRef: row.paymentRef,
      receipt: null,
    };
  }
  return {
    ...common,
    type: 'expense',
    splitMethod: row.splitMethod!,
    splitInput: row.splitInput as SplitInput | null,
    payers: lines.payers,
    shares: lines.shares,
    paymentMethod: null,
    paymentRef: null,
    receipt,
  };
}

const toUserRef = (p: repo.PersonRow): UserRef => ({
  id: p.id,
  name: p.name,
  avatarUrl: p.avatarUrl,
  isPlaceholder: p.isPlaceholder,
  isDeleted: p.isDeleted,
});

/** Everyone an expense names: payers and every person listed in the split, zero shares included. */
function peopleIn(input: UpdateExpense): string[] {
  const split = input.split;
  const inSplit =
    split.method === 'equal'
      ? split.participants
      : split.method === 'exact'
        ? split.amounts.map((a) => a.userId)
        : split.method === 'percent'
          ? split.basisPoints.map((p) => p.userId)
          : split.shares.map((s) => s.userId);
  return [...new Set([...input.payers.map((p) => p.userId), ...inSplit])];
}

/** IDs are compared as Postgres prints them: lower case. */
const lower = <T extends { userId: string }>(line: T): T => ({
  ...line,
  userId: line.userId.toLowerCase(),
});

function lowerSplit(split: SplitInput): SplitInput {
  switch (split.method) {
    case 'equal':
      return { method: 'equal', participants: split.participants.map((u) => u.toLowerCase()) };
    case 'exact':
      return { method: 'exact', amounts: split.amounts.map(lower) };
    case 'percent':
      return { method: 'percent', basisPoints: split.basisPoints.map(lower) };
    case 'shares':
      return { method: 'shares', shares: split.shares.map(lower) };
  }
}

const isoDate = (date: Date) => date.toISOString().slice(0, 10);

/** Cursors are base64url JSON of the last row's [occurredOn, id], opaque to clients. */
export function encodeCursor(row: Pick<repo.TransactionRow, 'occurredOn' | 'id'>): string {
  return Buffer.from(JSON.stringify([row.occurredOn, row.id])).toString('base64url');
}

export function decodeCursor(cursor: string): [string, string] {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(value[0]) &&
      typeof value[1] === 'string' &&
      /^[0-9a-f-]{36}$/.test(value[1])
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // fall through
  }
  throw invalid(['cursor'], 'Invalid cursor');
}
