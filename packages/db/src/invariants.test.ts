// The nightly invariant check: silent on a correct database, and it finds each kind of corruption.
// Corruption has to get past the commit-time triggers, so it's written with triggers switched off
// (session_replication_role = replica, which the test database's superuser may set). The tests
// share one database (cloning one per test is slow when every package's tests run at once), so
// each puts back what it broke before it ends.

import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from './client';
import { checkInvariants, isClean, summarize } from './invariants';
import {
  createTestDatabase,
  insertGroup,
  insertReceipt,
  insertTransaction,
  insertUser,
  type TestDatabase,
} from './testing';

let t: TestDatabase;
let a: string, b: string, groupId: string, transactionId: string;

// A and B in a group, and one correct expense: A paid 2,000, split equally.
beforeAll(async () => {
  t = await createTestDatabase();
  a = (await insertUser(t.db, { name: 'A' })).id;
  b = (await insertUser(t.db, { name: 'B' })).id;
  groupId = (await insertGroup(t.db, [a, b])).id;
  transactionId = await insertTransaction(t.db, {
    groupId,
    createdBy: a,
    amount: 2000,
    payers: [{ userId: a, amount: 2000 }],
    shares: [
      { userId: a, amount: 1000 },
      { userId: b, amount: 1000 },
    ],
  });
});
afterAll(() => t.drop());

/** Runs one statement with the commit-time triggers off, as only a bug or a hand edit could. */
async function withoutTriggers(text: string, values: unknown[]) {
  const client = await t.pool.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await client.query(text, values);
  } finally {
    await client.query('SET session_replication_role = DEFAULT');
    client.release();
  }
}

describe('checkInvariants', () => {
  it('finds nothing on a correct database', async () => {
    const report = await checkInvariants(t.db);
    expect(report).toEqual({
      transactionSums: [],
      groupNets: [],
      inactiveMembers: [],
      claimedInSplitInput: [],
      receiptLinks: [],
      deletedExpenseReceipts: [],
      unfinishedReceiptDeletions: [],
    });
    expect(isClean(report)).toBe(true);
  });

  it('finds a transaction whose shares don’t add up, and the group nets it unbalances', async () => {
    const share =
      'UPDATE transaction_shares SET amount = amount + $3 WHERE transaction_id = $1 AND user_id = $2';
    await withoutTriggers(share, [transactionId, b, 1]);
    try {
      const report = await checkInvariants(t.db);
      expect(report.transactionSums).toEqual([
        { transactionId, amount: 2000, paid: 2000, shared: 2001 },
      ]);
      expect(report.groupNets).toEqual([{ groupId, currency: 'INR', total: -1 }]);
      expect(summarize(report)).toEqual({
        transactionSums: 1,
        groupNets: 1,
        inactiveMembers: 0,
        claimedInSplitInput: 0,
        receiptLinks: 0,
        deletedExpenseReceipts: 0,
        unfinishedReceiptDeletions: 0,
      });
      expect(isClean(report)).toBe(false);
    } finally {
      await withoutTriggers(share, [transactionId, b, -1]);
    }
    expect(isClean(await checkInvariants(t.db))).toBe(true);
  });

  it('finds a live transaction written after someone in it left, and only that', async () => {
    // B joined four days ago and left yesterday; the expense was created while B was a member,
    // then edited (or restored) today, after B left.
    await t.pool.query(
      `UPDATE group_members
       SET joined_at = now() - interval '4 days', left_at = now() - interval '1 day'
       WHERE group_id = $1 AND user_id = $2`,
      [groupId, b],
    );
    await t.pool.query(
      `UPDATE transactions SET created_at = now() - interval '3 days', updated_at = now()
       WHERE id = $1`,
      [transactionId],
    );
    try {
      expect((await checkInvariants(t.db)).inactiveMembers).toEqual([{ transactionId, userId: b }]);

      // Not edited since it was created, before B left: history, and fine.
      await t.pool.query('UPDATE transactions SET updated_at = NULL WHERE id = $1', [
        transactionId,
      ]);
      expect((await checkInvariants(t.db)).inactiveMembers).toEqual([]);
    } finally {
      await t.pool.query(
        'UPDATE group_members SET left_at = NULL WHERE group_id = $1 AND user_id = $2',
        [groupId, b],
      );
    }
  });

  it('finds a live split input naming a claimed placeholder, but not a deleted one', async () => {
    // B was a placeholder, since claimed by C; the expense's split input still names B.
    const c = (await insertUser(t.db, { name: 'C' })).id;
    const setInput = 'UPDATE transactions SET split_method = $2, split_input = $3 WHERE id = $1';
    await t.pool.query(setInput, [
      transactionId,
      'equal',
      JSON.stringify({ method: 'equal', participants: [a, b] }),
    ]);
    await t.pool.query('UPDATE users SET merged_into = $2 WHERE id = $1', [b, c]);
    try {
      const report = await checkInvariants(t.db);
      expect(report.claimedInSplitInput).toEqual([{ transactionId, userId: b }]);
      expect(summarize(report).claimedInSplitInput).toBe(1);
      expect(isClean(report)).toBe(false);

      await t.pool.query(
        'UPDATE transactions SET deleted_at = now(), deleted_by = $2 WHERE id = $1',
        [transactionId, a],
      );
      expect((await checkInvariants(t.db)).claimedInSplitInput).toEqual([]);
    } finally {
      await t.pool.query('UPDATE users SET merged_into = NULL WHERE id = $1', [b]);
      await t.pool.query(
        'UPDATE transactions SET deleted_at = NULL, deleted_by = NULL, split_method = $2, split_input = NULL WHERE id = $1',
        [transactionId, 'exact'],
      );
    }
    expect(isClean(await checkInvariants(t.db))).toBe(true);
  });

  it('needs nothing more than the read-only role, which can’t write', async () => {
    // As in production: a login role whose only rights come from fairshare_readonly.
    const role = `invariants_${randomBytes(4).toString('hex')}`;
    const password = randomBytes(12).toString('hex');
    await t.pool.query(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' IN ROLE fairshare_readonly`,
    );
    const url = new URL(t.url);
    url.username = role;
    url.password = password;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      expect(isClean(await checkInvariants(createDb(pool)))).toBe(true);
      await expect(
        pool.query('UPDATE users SET name = $1 WHERE id = $2', ['X', a]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await pool.end();
      await t.pool.query(`DROP ROLE ${role}`);
    }
  });

  describe('bills', () => {
    /** An expense of A's in `group`, with a bill uploaded to `billGroup`. */
    async function expenseWithBill(group: string, billGroup = group) {
      const receipt = await insertReceipt(t.db, {
        groupId: billGroup,
        uploadedBy: a,
        attachedAt: new Date(),
      });
      await t.pool.query('UPDATE receipts SET storage_key = $2 WHERE id = $1', [
        receipt.id,
        `kept/${receipt.id}`,
      ]);
      const id = await insertTransaction(t.db, {
        groupId: group,
        createdBy: a,
        amount: 500,
        payers: [{ userId: a, amount: 500 }],
        shares: [{ userId: a, amount: 500 }],
        receiptId: receipt.id,
      });
      return { transactionId: id, receiptId: receipt.id };
    }

    it('finds an expense whose bill was uploaded in another group', async () => {
      const other = (await insertGroup(t.db, [a])).id;
      const wrong = await expenseWithBill(groupId, other);
      const right = await expenseWithBill(groupId);
      const report = await checkInvariants(t.db);
      expect(report.receiptLinks).toEqual([wrong]);
      expect(report.receiptLinks).not.toContainEqual(right);
      await t.pool.query('UPDATE receipts SET group_id = $2 WHERE id = $1', [
        wrong.receiptId,
        groupId,
      ]);
      expect((await checkInvariants(t.db)).receiptLinks).toEqual([]);
    });

    it('finds a deleted expense whose bill wasn’t marked for deletion', async () => {
      const bill = await expenseWithBill(groupId);
      await t.pool.query(
        'UPDATE transactions SET deleted_at = now(), deleted_by = $2 WHERE id = $1',
        [bill.transactionId, a],
      );
      expect((await checkInvariants(t.db)).deletedExpenseReceipts).toEqual([bill]);
      await t.pool.query(
        `UPDATE receipts SET delete_requested_at = now(), deleted_reason = 'expense_deleted' WHERE id = $1`,
        [bill.receiptId],
      );
      expect((await checkInvariants(t.db)).deletedExpenseReceipts).toEqual([]);
    });

    it('finds a file deletion decided over a day ago and still not done', async () => {
      const stale = await insertReceipt(t.db, {
        groupId,
        uploadedBy: a,
        deleteRequestedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        deletedReason: 'discarded',
      });
      const recent = await insertReceipt(t.db, {
        groupId,
        uploadedBy: a,
        deleteRequestedAt: new Date(),
        deletedReason: 'removed',
      });
      const report = await checkInvariants(t.db);
      expect(report.unfinishedReceiptDeletions).toEqual([
        { receiptId: stale.id, reason: 'discarded' },
      ]);
      expect(summarize(report).unfinishedReceiptDeletions).toBe(1);
      for (const id of [stale.id, recent.id]) {
        await t.pool.query(
          'UPDATE receipts SET storage_key = NULL, file_deleted_at = now() WHERE id = $1',
          [id],
        );
      }
      expect(isClean(await checkInvariants(t.db))).toBe(true);
    });
  });
});
