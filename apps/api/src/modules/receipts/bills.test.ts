// Bills on expenses (docs/plans/bill-upload.md), against a real database with a memory bucket:
// uploading, attaching, seeing, replacing, removing, and every way a bill's file is deleted.

import {
  CreateReceiptResponse,
  ErrorEnvelope,
  ExpenseTransaction,
  Group,
  InviteCreated,
  MAX_RECEIPT_BYTES as CONTRACT_MAX,
  TransactionHistory,
  type CreateExpense,
} from '@fairshare/contracts';
import { MAX_RECEIPT_BYTES, receipts } from '@fairshare/db';
import { checkInvariants, summarize } from '@fairshare/db/testing';
import { eq, inArray } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '../../lib/ids';
import { MemoryObjectStore } from '../../lib/object-store';
import { integrationApp } from '../../testing/integration';
import {
  ABANDONED_AFTER_MS,
  deleteBillFiles,
  incomingKey,
  keptKey,
  looksLike,
  sweepAllBills,
  sweepBills,
} from './bills';

const store = new MemoryObjectStore();
const ctx = await integrationApp({ store, receiptLimiter: { consume: () => ({ allowed: true }) } });
afterAll(() => ctx.drop());

/** A photo with Exif GPS, XMP, IPTC and a comment (src/lib/fixtures). */
const PHOTO = new Uint8Array(
  readFileSync(new URL('../../lib/fixtures/metadata.jpg', import.meta.url)),
);
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');

type Who = Awaited<ReturnType<typeof ctx.person>>;
let people = 0;
const person = (name: string) => ctx.person(`${name}-${++people}@example.com`);

async function groupOf(owner: Who, ...others: Who[]) {
  const group = Group.parse(
    (
      await ctx.call(owner, 'POST', '/api/v1/groups', {
        id: uuidv7(),
        name: 'Goa',
        currency: 'INR',
      })
    ).body,
  );
  for (const who of others) {
    const invite = InviteCreated.parse(
      (await ctx.call(owner, 'POST', `/api/v1/groups/${group.id}/invites`, {})).body,
    );
    const token = invite.url.split('/').pop()!;
    expect((await ctx.call(who, 'POST', `/api/v1/invites/${token}/accept`, {})).status).toBe(200);
  }
  return group.id;
}

const errorCode = (body: unknown) => ErrorEnvelope.parse(body).error.code;

/** Starts a bill and uploads its file, as the app does. Returns its ID. */
async function uploaded(who: Who, groupId: string, file: 'photo' | 'pdf' = 'photo') {
  const id = uuidv7();
  const bytes = file === 'photo' ? PHOTO : PDF;
  const res = await ctx.call(who, 'POST', `/api/v1/groups/${groupId}/receipts`, {
    id,
    contentType: file === 'photo' ? 'image/jpeg' : 'application/pdf',
    byteLength: bytes.length,
    ...(file === 'pdf' && { fileName: 'Amazon order.pdf' }),
  });
  expect(res.status).toBe(201);
  store.put(incomingKey(id), bytes, file === 'photo' ? 'image/jpeg' : 'application/pdf');
  return id;
}

/** A ₹1,000 expense paid by `payer`, split equally among `among`. */
const expense = (payer: string, among: string[], extra: Partial<CreateExpense> = {}) => ({
  id: uuidv7(),
  description: 'Thalassa',
  amount: 100_000,
  currency: 'INR',
  occurredOn: '2026-11-28',
  payers: [{ userId: payer, amount: 100_000 }],
  split: { method: 'equal' as const, participants: among },
  ...extra,
});

async function addExpense(who: Who, groupId: string, body: ReturnType<typeof expense>) {
  const res = await ctx.call(who, 'POST', `/api/v1/groups/${groupId}/expenses`, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return ExpenseTransaction.parse(res.body);
}

/** PUT /transactions/:id with If-Match. */
async function edit(who: Who, tx: ExpenseTransaction, patch: Record<string, unknown>) {
  const body = {
    description: tx.description,
    amount: tx.amount,
    currency: tx.currency,
    occurredOn: tx.occurredOn,
    payers: tx.payers,
    split: tx.splitInput,
    ...patch,
  };
  const res = await ctx.request(`/api/v1/transactions/${tx.id}`, {
    method: 'PUT',
    cookie: who.cookie,
    headers: { 'If-Match': `"${tx.version}"` },
    body,
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

const row = async (id: string) =>
  (await ctx.db.select().from(receipts).where(eq(receipts.id, id)))[0]!;

const file = (who: Who, id: string) =>
  ctx.request(`/api/v1/receipts/${id}/file`, { cookie: who.cookie });

const settle = (who: Who, groupId: string, from: string, to: string, amount: number) =>
  ctx.call(who, 'POST', `/api/v1/groups/${groupId}/settlements`, {
    id: uuidv7(),
    fromUserId: from,
    toUserId: to,
    amount,
    currency: 'INR',
    occurredOn: '2026-11-29',
    method: 'upi',
  });

describe('GET /features and the limits', () => {
  it('says bills are on with a bucket', async () => {
    const asha = await person('asha');
    expect((await ctx.call(asha, 'GET', '/api/v1/features')).body).toEqual({ receipts: true });
  });

  it('caps a bill at 5 MB in the database and the contracts alike', () => {
    expect(MAX_RECEIPT_BYTES).toBe(CONTRACT_MAX);
  });

  it('knows a JPEG and a PDF by their bytes', () => {
    expect(looksLike('image/jpeg', PHOTO)).toBe(true);
    expect(looksLike('application/pdf', PDF)).toBe(true);
    expect(looksLike('image/jpeg', PDF)).toBe(false);
    expect(looksLike('application/pdf', PHOTO)).toBe(false);
    expect(looksLike('image/png', PHOTO)).toBe(false);
  });
});

describe('starting an upload', () => {
  it('answers with where to upload; a retry gets the same bill until it’s attached', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const id = uuidv7();
    const body = { id, contentType: 'application/pdf', byteLength: 1234, fileName: 'bill.pdf' };
    const res = await ctx.call(asha, 'POST', `/api/v1/groups/${groupId}/receipts`, body);
    expect(res.status).toBe(201);
    const created = CreateReceiptResponse.parse(res.body);
    expect(created.receipt).toEqual({
      id,
      contentType: 'application/pdf',
      byteLength: 1234,
      fileName: 'bill.pdf',
      deletedReason: null,
    });
    expect(created.upload?.headers).toEqual({ 'Content-Type': 'application/pdf' });
    expect(new URL(created.upload!.url).pathname).toBe(`/${incomingKey(id)}`);

    const replay = await ctx.call(asha, 'POST', `/api/v1/groups/${groupId}/receipts`, body);
    expect(replay.status).toBe(200);
    expect(CreateReceiptResponse.parse(replay.body).upload).not.toBeNull();

    // Another body, or someone else, with the same ID.
    const bilal = await person('bilal');
    const other = await groupOf(bilal);
    for (const [who, group, patch] of [
      [asha, groupId, { byteLength: 999 }],
      [bilal, other, {}],
    ] as const) {
      const conflict = await ctx.call(who, 'POST', `/api/v1/groups/${group}/receipts`, {
        ...body,
        ...patch,
      });
      expect([conflict.status, errorCode(conflict.body)]).toEqual([409, 'ID_CONFLICT']);
    }
  });

  it('is only for the group’s members', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const outsider = await person('outsider');
    const res = await ctx.call(outsider, 'POST', `/api/v1/groups/${groupId}/receipts`, {
      id: uuidv7(),
      contentType: 'image/jpeg',
      byteLength: 100,
    });
    expect(res.status).toBe(404);
  });
});

describe('attaching a bill to a new expense', () => {
  it('keeps it with the expense, where everyone in the group sees it', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const id = await uploaded(asha, groupId);
    // Before it's attached, only Asha may see it.
    expect((await file(asha, id)).status).toBe(200);
    expect((await file(bilal, id)).status).toBe(404);

    const body = expense(asha.id, [asha.id, bilal.id], { receiptId: id });
    const saved = await addExpense(asha, groupId, body);
    expect(saved.receipt).toEqual({
      id,
      contentType: 'image/jpeg',
      byteLength: PHOTO.length,
      fileName: null,
      deletedReason: null,
    });
    expect(await row(id)).toMatchObject({ storageKey: keptKey(id), deleteRequestedAt: null });
    expect(await store.head(keptKey(id))).not.toBeNull();
    expect(await store.head(incomingKey(id))).toBeNull();

    // Bilal sees it now, with its metadata (GPS and all) taken out.
    const res = await file(bilal, id);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300');
    const served = Buffer.from(await res.arrayBuffer()).toString('latin1');
    expect(served).not.toContain('Exif');
    expect(served).not.toContain('Bengaluru');
    expect((await file(await person('outsider'), id)).status).toBe(404);

    // A retry of the same expense is the same expense; the bill isn't attached twice.
    const replay = await ctx.call(asha, 'POST', `/api/v1/groups/${groupId}/expenses`, body);
    expect(replay.status).toBe(200);
    // It can't be attached anywhere else now, or discarded.
    const again = await ctx.call(
      asha,
      'POST',
      `/api/v1/groups/${groupId}/expenses`,
      expense(asha.id, [asha.id], { receiptId: id }),
    );
    expect([again.status, errorCode(again.body)]).toEqual([409, 'RECEIPT_UNAVAILABLE']);
    const discard = await ctx.call(asha, 'DELETE', `/api/v1/receipts/${id}`);
    expect([discard.status, errorCode(discard.body)]).toEqual([409, 'RECEIPT_UNAVAILABLE']);
  });

  it('serves a PDF inline, with its name', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const id = await uploaded(asha, groupId, 'pdf');
    await addExpense(asha, groupId, expense(asha.id, [asha.id], { receiptId: id }));
    const res = await file(asha, id);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Content-Disposition')).toBe(
      `inline; filename="Amazon order.pdf"; filename*=UTF-8''Amazon%20order.pdf`,
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
  });

  it('refuses a bill not uploaded, not what was declared, someone else’s or another group’s', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const save = (receiptId: string) =>
      ctx.call(
        asha,
        'POST',
        `/api/v1/groups/${groupId}/expenses`,
        expense(asha.id, [asha.id], { receiptId }),
      );
    const expect409 = async (receiptId: string, code: string, status = 409) => {
      const res = await save(receiptId);
      expect([res.status, errorCode(res.body)]).toEqual([status, code]);
    };

    // Started, but nothing uploaded.
    const empty = uuidv7();
    await ctx.call(asha, 'POST', `/api/v1/groups/${groupId}/receipts`, {
      id: empty,
      contentType: 'image/jpeg',
      byteLength: PHOTO.length,
    });
    await expect409(empty, 'RECEIPT_NOT_UPLOADED');
    // Uploaded with another size, or as another type.
    store.put(incomingKey(empty), PHOTO.subarray(0, 100));
    await expect409(empty, 'RECEIPT_NOT_UPLOADED');
    store.put(incomingKey(empty), PHOTO, 'application/pdf');
    await expect409(empty, 'RECEIPT_NOT_UPLOADED');
    // The declared size and type, but not a JPEG.
    store.put(incomingKey(empty), new Uint8Array(PHOTO.length).fill(7));
    await expect409(empty, 'RECEIPT_FILE_INVALID', 422);
    // Fixed, it attaches.
    store.put(incomingKey(empty), PHOTO);
    expect((await save(empty)).status).toBe(201);

    await expect409(await uploaded(bilal, groupId), 'RECEIPT_UNAVAILABLE');
    await expect409(await uploaded(asha, await groupOf(asha)), 'RECEIPT_UNAVAILABLE');
    await expect409(uuidv7(), 'RECEIPT_UNAVAILABLE');
  });
});

describe('changing an expense’s bill', () => {
  it('adds, keeps, replaces and removes it, each in the history', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    let tx = await addExpense(asha, groupId, expense(asha.id, [asha.id, bilal.id]));

    // Added on edit, by Bilal.
    const first = await uploaded(bilal, groupId);
    let res = await edit(bilal, tx, { receiptId: first });
    expect(res.status).toBe(200);
    tx = ExpenseTransaction.parse(res.body);
    expect([tx.version, tx.receipt?.id]).toEqual([2, first]);

    // Left out: kept, and nothing changes.
    res = await edit(asha, tx, {});
    tx = ExpenseTransaction.parse(res.body);
    expect([tx.version, tx.receipt?.id]).toEqual([2, first]);
    res = await edit(asha, tx, { receiptId: first });
    expect(ExpenseTransaction.parse(res.body).version).toBe(2);

    // Replaced: the old one's file is deleted.
    const second = await uploaded(asha, groupId, 'pdf');
    tx = ExpenseTransaction.parse((await edit(asha, tx, { receiptId: second })).body);
    expect(tx.receipt?.id).toBe(second);
    expect(await row(first)).toMatchObject({ deletedReason: 'replaced', storageKey: null });
    expect(await store.head(keptKey(first))).toBeNull();
    expect((await file(asha, first)).status).toBe(404);

    // Removed.
    tx = ExpenseTransaction.parse((await edit(asha, tx, { receiptId: null })).body);
    expect([tx.version, tx.receipt]).toEqual([4, null]);
    expect(await row(second)).toMatchObject({ deletedReason: 'removed', storageKey: null });

    const history = TransactionHistory.parse(
      (await ctx.call(asha, 'GET', `/api/v1/transactions/${tx.id}/history`)).body,
    );
    const bills = history.items
      .filter((e) => e.verb === 'transaction.updated')
      .map((e) => [
        (e.before as { receiptId?: string | null }).receiptId ?? null,
        (e.after as { receiptId?: string | null }).receiptId ?? null,
      ]);
    expect(bills).toEqual([
      [null, first],
      [first, second],
      [second, null],
    ]);
  });

  it('leaves nothing behind when the edit is refused', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const tx = await addExpense(asha, groupId, expense(asha.id, [asha.id]));
    const id = await uploaded(asha, groupId);
    // Someone who isn't in the group: refused after the bill was copied to kept/.
    const res = await edit(asha, tx, {
      receiptId: id,
      split: { method: 'equal', participants: [asha.id, uuidv7()] },
    });
    expect(res.status).toBe(422);
    expect(await store.head(keptKey(id))).toBeNull();
    expect(await row(id)).toMatchObject({ storageKey: incomingKey(id), attachedAt: null });
    // And the bill can still be attached.
    expect((await edit(asha, tx, { receiptId: id })).status).toBe(200);
  });
});

describe('deleting an expense', () => {
  it('deletes its bill for good; restoring brings the expense back without it', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const id = await uploaded(asha, groupId);
    const tx = await addExpense(asha, groupId, expense(asha.id, [asha.id], { receiptId: id }));
    const del = await ctx.request(`/api/v1/transactions/${tx.id}`, {
      method: 'DELETE',
      cookie: asha.cookie,
      headers: { 'If-Match': '"1"' },
    });
    expect(del.status).toBe(200);
    expect(await row(id)).toMatchObject({ deletedReason: 'expense_deleted', storageKey: null });
    expect(await store.head(keptKey(id))).toBeNull();
    const gone = await file(asha, id);
    expect(gone.status).toBe(404);
    expect(ErrorEnvelope.parse(await gone.json()).error.message).toBe('This bill was deleted.');

    const restored = await ctx.request(`/api/v1/transactions/${tx.id}/restore`, {
      method: 'POST',
      cookie: asha.cookie,
      headers: { 'If-Match': '"2"' },
    });
    expect(restored.status).toBe(200);
    expect(ExpenseTransaction.parse(await restored.json()).receipt).toMatchObject({
      id,
      deletedReason: 'expense_deleted',
    });
  });
});

describe('settling up', () => {
  it('deletes the group’s bills when a payment leaves every balance at zero', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const dinner = await uploaded(asha, groupId);
    const taxi = await uploaded(bilal, groupId, 'pdf');
    // Asha paid ₹1,000 for both; Bilal paid ₹400 for both: Bilal owes Asha ₹300.
    await addExpense(asha, groupId, expense(asha.id, [asha.id, bilal.id], { receiptId: dinner }));
    await addExpense(
      bilal,
      groupId,
      expense(bilal.id, [asha.id, bilal.id], {
        receiptId: taxi,
        amount: 40_000,
        payers: [{ userId: bilal.id, amount: 40_000 }],
      }),
    );

    // A part payment: bills stay.
    expect((await settle(bilal, groupId, bilal.id, asha.id, 10_000)).status).toBe(201);
    for (const id of [dinner, taxi]) expect((await row(id)).deleteRequestedAt).toBeNull();

    // The rest: everyone at zero, so both bills go.
    expect((await settle(bilal, groupId, bilal.id, asha.id, 20_000)).status).toBe(201);
    for (const id of [dinner, taxi]) {
      expect(await row(id)).toMatchObject({ deletedReason: 'group_settled', storageKey: null });
      expect(await store.head(keptKey(id))).toBeNull();
    }
    // The expenses stay, and say why their bills are gone.
    const page = (await ctx.call(asha, 'GET', `/api/v1/groups/${groupId}/transactions`)).body as {
      items: { receipt: { deletedReason: string } | null }[];
    };
    expect(page.items.flatMap((t) => (t.receipt ? [t.receipt.deletedReason] : []))).toEqual([
      'group_settled',
      'group_settled',
    ]);

    // An expense added afterwards keeps its bill until the next settle-up.
    const later = await uploaded(asha, groupId);
    await addExpense(asha, groupId, expense(asha.id, [asha.id, bilal.id], { receiptId: later }));
    expect((await row(later)).deleteRequestedAt).toBeNull();
  });

  it('isn’t triggered by an expense that leaves the balances at zero on its own', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const id = await uploaded(asha, groupId);
    // Paid by Asha for Asha alone: nobody owes anybody.
    await addExpense(asha, groupId, expense(asha.id, [asha.id], { receiptId: id }));
    expect((await row(id)).deleteRequestedAt).toBeNull();
    expect((await file(bilal, id)).status).toBe(200);
  });

  it('counts a payment that’s edited or restored to settle the group', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const id = await uploaded(asha, groupId);
    await addExpense(asha, groupId, expense(asha.id, [asha.id, bilal.id], { receiptId: id }));
    // Bilal owes ₹500; pays ₹400, then the payment is corrected to ₹500.
    const payment = (await settle(bilal, groupId, bilal.id, asha.id, 40_000)).body as {
      id: string;
    };
    expect((await row(id)).deleteRequestedAt).toBeNull();
    const fixed = await ctx.request(`/api/v1/transactions/${payment.id}`, {
      method: 'PUT',
      cookie: bilal.cookie,
      headers: { 'If-Match': '"1"' },
      body: {
        fromUserId: bilal.id,
        toUserId: asha.id,
        amount: 50_000,
        currency: 'INR',
        occurredOn: '2026-11-29',
        method: 'upi',
      },
    });
    expect(fixed.status).toBe(200);
    expect((await row(id)).deletedReason).toBe('group_settled');

    // In another group: deleted, then restored.
    const other = await groupOf(asha, bilal);
    const bill = await uploaded(asha, other);
    await addExpense(asha, other, expense(asha.id, [asha.id, bilal.id], { receiptId: bill }));
    const pay = (await settle(bilal, other, bilal.id, asha.id, 50_000)).body as { id: string };
    // That settled it already; bring the bill's state back to test restore on a fresh one.
    expect((await row(bill)).deletedReason).toBe('group_settled');
    const del = await ctx.request(`/api/v1/transactions/${pay.id}`, {
      method: 'DELETE',
      cookie: bilal.cookie,
      headers: { 'If-Match': '"1"' },
    });
    expect(del.status).toBe(200);
    const second = await uploaded(asha, other);
    await addExpense(asha, other, expense(asha.id, [asha.id], { receiptId: second }));
    expect((await row(second)).deleteRequestedAt).toBeNull();
    const restore = await ctx.request(`/api/v1/transactions/${pay.id}/restore`, {
      method: 'POST',
      cookie: bilal.cookie,
      headers: { 'If-Match': '"2"' },
    });
    expect(restore.status).toBe(200);
    expect((await row(second)).deletedReason).toBe('group_settled');
  });
});

describe('discarding an upload', () => {
  it('deletes it at once, only for its uploader, and is idempotent', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const id = await uploaded(asha, groupId);
    expect((await ctx.call(bilal, 'DELETE', `/api/v1/receipts/${id}`)).status).toBe(404);
    expect((await ctx.call(asha, 'DELETE', `/api/v1/receipts/${id}`)).status).toBe(204);
    expect(await row(id)).toMatchObject({ deletedReason: 'discarded', storageKey: null });
    expect(await store.head(incomingKey(id))).toBeNull();
    expect((await ctx.call(asha, 'DELETE', `/api/v1/receipts/${id}`)).status).toBe(204);
    // And it can't be attached any more.
    const res = await ctx.call(
      asha,
      'POST',
      `/api/v1/groups/${groupId}/expenses`,
      expense(asha.id, [asha.id], { receiptId: id }),
    );
    expect(errorCode(res.body)).toBe('RECEIPT_UNAVAILABLE');
  });
});

describe('the sweep', () => {
  it('deletes uploads never attached within a day, and finishes deletions that failed', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const old = await uploaded(asha, groupId);
    const fresh = await uploaded(asha, groupId);
    await ctx.db
      .update(receipts)
      .set({ createdAt: new Date(Date.now() - ABANDONED_AFTER_MS - 60_000) })
      .where(eq(receipts.id, old));

    // A bucket that fails once: the deletion is logged and left marked.
    const failing = {
      store: Object.assign(Object.create(store) as MemoryObjectStore, {
        delete: vi.fn().mockRejectedValueOnce(new Error('bucket down')),
      }),
      log: { warn: vi.fn(), error: vi.fn() },
    };
    const discarded = await uploaded(asha, groupId);
    await ctx.db
      .update(receipts)
      .set({ deleteRequestedAt: new Date(), deletedReason: 'discarded' })
      .where(eq(receipts.id, discarded));
    expect(await deleteBillFiles(ctx.db, failing, [discarded])).toBe(0);
    expect(failing.log.warn).toHaveBeenCalledOnce();
    expect((await row(discarded)).fileDeletedAt).toBeNull();

    const log = { warn: vi.fn(), error: vi.fn() };
    const counts = await sweepBills(ctx.db, { store, log });
    expect(counts.abandoned).toBeGreaterThanOrEqual(1);
    expect(counts.deleted).toBeGreaterThanOrEqual(2);
    expect(await row(old)).toMatchObject({ deletedReason: 'abandoned', storageKey: null });
    expect(await row(discarded)).toMatchObject({ storageKey: null });
    expect((await row(fresh)).deleteRequestedAt).toBeNull();
    expect(await sweepBills(ctx.db, { store, log })).toEqual({
      abandoned: 0,
      deleted: 0,
      failed: 0,
    });
  });
});

describe('the nightly sweep', () => {
  /** n uploads by a new person, each over a day old. */
  async function abandonedUploads(n: number) {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await uploaded(asha, groupId));
    await ctx.db
      .update(receipts)
      .set({ createdAt: new Date(Date.now() - ABANDONED_AFTER_MS - 60_000) })
      .where(inArray(receipts.id, ids));
    return ids;
  }

  it('sweeps again until nothing is left, however many batches that takes', async () => {
    const ids = await abandonedUploads(3);
    const log = { warn: vi.fn(), error: vi.fn() };
    // A batch of one, so three uploads take three full sweeps and a fourth that finds nothing.
    const counts = await sweepAllBills(ctx.db, { store, log }, { batch: 1 });
    expect(counts.abandoned).toBeGreaterThanOrEqual(3);
    expect(counts.deleted).toBe(counts.abandoned);
    expect(counts.sweeps).toBe(counts.abandoned + 1);
    for (const id of ids) {
      expect(await row(id)).toMatchObject({ deletedReason: 'abandoned', storageKey: null });
      expect(await store.head(incomingKey(id))).toBeNull();
    }
    expect(log.warn).not.toHaveBeenCalled();
    expect(await sweepAllBills(ctx.db, { store, log })).toEqual({
      abandoned: 0,
      deleted: 0,
      failed: 0,
      sweeps: 1,
    });
  });

  it('stops at a deletion that fails instead of retrying the bucket, and stops at its limit', async () => {
    const ids = await abandonedUploads(2);
    const failing = {
      store: Object.assign(Object.create(store) as MemoryObjectStore, {
        delete: vi.fn().mockRejectedValue(new Error('bucket down')),
      }),
      log: { warn: vi.fn(), error: vi.fn() },
    };
    const counts = await sweepAllBills(ctx.db, failing, { batch: 1 });
    // The first sweep marks one and can't delete it, so the run ends there.
    expect(counts).toEqual({ abandoned: 1, deleted: 0, failed: 1, sweeps: 1 });
    expect(failing.log.warn).toHaveBeenCalledOnce();

    // With the bucket back, a run is cut off at maxSweeps; the next one finishes.
    const log = { warn: vi.fn(), error: vi.fn() };
    expect((await sweepAllBills(ctx.db, { store, log }, { batch: 1, maxSweeps: 1 })).sweeps).toBe(
      1,
    );
    await sweepAllBills(ctx.db, { store, log });
    for (const id of ids) expect(await row(id)).toMatchObject({ storageKey: null });
  });
});

describe('accounts and groups', () => {
  it('deleting an account deletes its unattached uploads; its bills on expenses stay', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    const groupId = await groupOf(asha, bilal);
    const attached = await uploaded(bilal, groupId);
    const loose = await uploaded(bilal, groupId);
    await addExpense(bilal, groupId, expense(bilal.id, [bilal.id], { receiptId: attached }));
    expect((await ctx.call(bilal, 'DELETE', '/api/v1/me', { confirm: 'DELETE' })).status).toBe(204);
    expect(await row(loose)).toMatchObject({ deletedReason: 'discarded', storageKey: null });
    expect((await row(attached)).deleteRequestedAt).toBeNull();
    expect((await file(asha, attached)).status).toBe(200);
  });

  it('deleting a group deletes its bills', async () => {
    const asha = await person('asha');
    const groupId = await groupOf(asha);
    const attached = await uploaded(asha, groupId);
    const loose = await uploaded(asha, groupId);
    await addExpense(asha, groupId, expense(asha.id, [asha.id], { receiptId: attached }));
    expect((await ctx.call(asha, 'DELETE', `/api/v1/groups/${groupId}`)).status).toBe(204);
    expect((await row(attached)).deletedReason).toBe('group_settled');
    expect((await row(loose)).deletedReason).toBe('discarded');
    expect(store.objects.has(keptKey(attached))).toBe(false);
  });

  it('claiming a placeholder friend moves the friendship’s bills with its expenses', async () => {
    const asha = await person('asha');
    const bilal = await person('bilal');
    await groupOf(asha, bilal);
    const real = (await ctx.call(asha, 'POST', '/api/v1/friends', { userId: bilal.id })).body as {
      groupId: string;
    };
    const duplicate = (await ctx.call(asha, 'POST', '/api/v1/friends', { name: 'Bilal' })).body as {
      groupId: string;
      friend: { id: string };
    };
    const attached = await uploaded(asha, duplicate.groupId);
    const loose = await uploaded(asha, duplicate.groupId);
    await addExpense(
      asha,
      duplicate.groupId,
      expense(asha.id, [asha.id, duplicate.friend.id], { receiptId: attached }),
    );
    const invite = InviteCreated.parse(
      (
        await ctx.call(asha, 'POST', `/api/v1/groups/${duplicate.groupId}/invites`, {
          targetPlaceholderId: duplicate.friend.id,
        })
      ).body,
    );
    const token = invite.url.split('/').pop()!;
    expect(
      (
        await ctx.call(bilal, 'POST', `/api/v1/invites/${token}/accept`, {
          claimPlaceholderId: duplicate.friend.id,
        })
      ).status,
    ).toBe(200);
    for (const id of [attached, loose]) expect((await row(id)).groupId).toBe(real.groupId);
    expect((await file(bilal, attached)).status).toBe(200);
  });
});

describe('afterwards', () => {
  it('leaves nothing for the nightly check to find', async () => {
    expect(summarize(await checkInvariants(ctx.db))).toEqual({
      transactionSums: 0,
      groupNets: 0,
      inactiveMembers: 0,
      claimedInSplitInput: 0,
      receiptLinks: 0,
      deletedExpenseReceipts: 0,
      unfinishedReceiptDeletions: 0,
    });
  });
});

describe('without a bucket', () => {
  it('says bills are off, and refuses to start or attach one', async () => {
    const app = await integrationApp();
    try {
      const asha = await app.person('asha@example.com');
      expect((await app.call(asha, 'GET', '/api/v1/features')).body).toEqual({ receipts: false });
      const groupId = Group.parse(
        (
          await app.call(asha, 'POST', '/api/v1/groups', {
            id: uuidv7(),
            name: 'G',
            currency: 'INR',
          })
        ).body,
      ).id;
      const start = await app.call(asha, 'POST', `/api/v1/groups/${groupId}/receipts`, {
        id: uuidv7(),
        contentType: 'image/jpeg',
        byteLength: 100,
      });
      expect([start.status, errorCode(start.body)]).toEqual([503, 'STORAGE_UNAVAILABLE']);
      const save = await app.call(
        asha,
        'POST',
        `/api/v1/groups/${groupId}/expenses`,
        expense(asha.id, [asha.id], { receiptId: uuidv7() }),
      );
      expect([save.status, errorCode(save.body)]).toEqual([503, 'STORAGE_UNAVAILABLE']);
    } finally {
      await app.drop();
    }
  });
});
