// The nightly invariant check (Blueprint 9.2): the database is read for anything that should be
// impossible. In a correct system every list here is always empty; a finding means a bug got past
// core, the service and the commit-time triggers, and is the "smoke alarm" the plan asks for.

import { sql } from 'drizzle-orm';
import type { Db } from './client';

export type InvariantReport = {
  /** I1–I3: a transaction whose payers or shares don't add up to its amount. */
  transactionSums: { transactionId: string; amount: number; paid: number; shared: number }[];
  /** I6: a group whose balances don't sum to zero in some currency. */
  groupNets: { groupId: string; currency: string; total: number }[];
  /** I8: a live transaction, last written after someone in it had left the group (or never joined). */
  inactiveMembers: { transactionId: string; userId: string }[];
  /** I12: a live transaction whose split input still names a claimed placeholder. */
  claimedInSplitInput: { transactionId: string; userId: string }[];
  /** I13: an expense whose bill belongs to another group. */
  receiptLinks: { transactionId: string; receiptId: string }[];
  /** I14: a deleted expense whose bill wasn't marked for deletion (docs/plans/bill-upload.md). */
  deletedExpenseReceipts: { transactionId: string; receiptId: string }[];
  /** A bill's file deletion decided over a day ago and not done: the sweep is failing. */
  unfinishedReceiptDeletions: { receiptId: string; reason: string }[];
};

/** At most this many examples of each kind, so one systematic bug can't flood the report. */
const LIMIT = 100;

/** Runs every check in one read-only transaction, so they all see the same moment. */
export async function checkInvariants(db: Db): Promise<InvariantReport> {
  return db.transaction(
    async (tx) => {
      const sums = await tx.execute<{
        transaction_id: string;
        amount: string;
        paid: string;
        shared: string;
      }>(sql`
        SELECT t.id AS transaction_id, t.amount,
               coalesce(p.total, 0) AS paid, coalesce(s.total, 0) AS shared
        FROM transactions t
        LEFT JOIN (SELECT transaction_id, sum(amount) AS total
                   FROM transaction_payers GROUP BY transaction_id) p ON p.transaction_id = t.id
        LEFT JOIN (SELECT transaction_id, sum(amount) AS total
                   FROM transaction_shares GROUP BY transaction_id) s ON s.transaction_id = t.id
        -- Deleted ones too: a restore would bring them back as they are.
        WHERE t.amount <> coalesce(p.total, 0) OR t.amount <> coalesce(s.total, 0)
        ORDER BY t.id
        LIMIT ${LIMIT}`);

      const nets = await tx.execute<{ group_id: string; currency: string; total: string }>(sql`
        SELECT group_id, currency, sum(amount) AS total
        FROM ledger
        GROUP BY group_id, currency
        HAVING sum(amount) <> 0
        ORDER BY group_id, currency
        LIMIT ${LIMIT}`);

      // Leaving needs a zero balance, so old transactions keep naming people who left; that's
      // fine. Wrong is one written (created, edited or restored) after they left: the service
      // refuses that with MEMBER_INACTIVE (I8).
      const inactive = await tx.execute<{ transaction_id: string; user_id: string }>(sql`
        SELECT DISTINCT t.id AS transaction_id, l.user_id
        FROM transactions t
        JOIN (SELECT transaction_id, user_id FROM transaction_payers
              UNION SELECT transaction_id, user_id FROM transaction_shares) l
          ON l.transaction_id = t.id
        LEFT JOIN group_members m ON m.group_id = t.group_id AND m.user_id = l.user_id
        WHERE t.deleted_at IS NULL
          AND (m.user_id IS NULL
               OR (m.left_at IS NOT NULL AND m.left_at < coalesce(t.updated_at, t.created_at)))
        ORDER BY t.id, l.user_id
        LIMIT ${LIMIT}`);

      // A claim renames the placeholder in every split input naming it (and the pre-deploy repair
      // fixed older claims), so no live input names someone merged into another user.
      const claimed = await tx.execute<{ transaction_id: string; user_id: string }>(sql`
        SELECT DISTINCT t.id AS transaction_id, u.id AS user_id
        FROM transactions t
        CROSS JOIN LATERAL jsonb_path_query(t.split_input, 'strict $.** ? (@.type() == "string")') v
        JOIN users u ON u.id::text = v #>> '{}' AND u.merged_into IS NOT NULL
        WHERE t.deleted_at IS NULL
        ORDER BY t.id, u.id
        LIMIT ${LIMIT}`);

      const links = await tx.execute<{ transaction_id: string; receipt_id: string }>(sql`
        SELECT t.id AS transaction_id, r.id AS receipt_id
        FROM transactions t
        JOIN receipts r ON r.id = t.receipt_id
        WHERE r.group_id <> t.group_id
        ORDER BY t.id
        LIMIT ${LIMIT}`);

      // Deleting an expense deletes its bill (decision 5), in the same transaction.
      const kept = await tx.execute<{ transaction_id: string; receipt_id: string }>(sql`
        SELECT t.id AS transaction_id, r.id AS receipt_id
        FROM transactions t
        JOIN receipts r ON r.id = t.receipt_id
        WHERE t.deleted_at IS NOT NULL AND r.delete_requested_at IS NULL
        ORDER BY t.id
        LIMIT ${LIMIT}`);

      // The server's sweep retries every 10 minutes; a day without success means it's broken.
      const unfinished = await tx.execute<{ receipt_id: string; reason: string }>(sql`
        SELECT id AS receipt_id, deleted_reason AS reason
        FROM receipts
        WHERE delete_requested_at < now() - interval '1 day' AND file_deleted_at IS NULL
        ORDER BY delete_requested_at
        LIMIT ${LIMIT}`);

      return {
        transactionSums: sums.rows.map((r) => ({
          transactionId: r.transaction_id,
          amount: Number(r.amount),
          paid: Number(r.paid),
          shared: Number(r.shared),
        })),
        groupNets: nets.rows.map((r) => ({
          groupId: r.group_id,
          currency: r.currency,
          total: Number(r.total),
        })),
        inactiveMembers: inactive.rows.map((r) => ({
          transactionId: r.transaction_id,
          userId: r.user_id,
        })),
        claimedInSplitInput: claimed.rows.map((r) => ({
          transactionId: r.transaction_id,
          userId: r.user_id,
        })),
        receiptLinks: links.rows.map((r) => ({
          transactionId: r.transaction_id,
          receiptId: r.receipt_id,
        })),
        deletedExpenseReceipts: kept.rows.map((r) => ({
          transactionId: r.transaction_id,
          receiptId: r.receipt_id,
        })),
        unfinishedReceiptDeletions: unfinished.rows.map((r) => ({
          receiptId: r.receipt_id,
          reason: r.reason,
        })),
      };
    },
    { accessMode: 'read only', isolationLevel: 'repeatable read' },
  );
}

/** How many findings of each kind: what the nightly job prints, since its logs are public. */
export function summarize(report: InvariantReport) {
  return {
    transactionSums: report.transactionSums.length,
    groupNets: report.groupNets.length,
    inactiveMembers: report.inactiveMembers.length,
    claimedInSplitInput: report.claimedInSplitInput.length,
    receiptLinks: report.receiptLinks.length,
    deletedExpenseReceipts: report.deletedExpenseReceipts.length,
    unfinishedReceiptDeletions: report.unfinishedReceiptDeletions.length,
  };
}

export const isClean = (report: InvariantReport) =>
  Object.values(summarize(report)).every((count) => count === 0);
