// @vitest-environment jsdom
// The expense form with a bill (docs/plans/bill-upload.md): attaching uploads at once and Save waits
// for it; a failed upload retries or is removed; an edit keeps, removes or replaces the saved bill.
// Preparing and uploading are stubbed (jsdom has no canvas, and nothing to upload to).

import type { Group, TransactionReceipt, UpdateExpense } from '@fairshare/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import { ExpenseForm, type ExpenseDraft } from '../expenses/expense-form';
import { emptySplit } from '../expenses/split-draft';
import type * as prepareModule from './prepare';
import { BillProblem, prepareBill, type PreparedBill } from './prepare';

type PrepareModule = typeof prepareModule;
import { uploadBill } from './upload';

vi.mock('./upload', () => ({ uploadBill: vi.fn() }));
vi.mock('./prepare', async (actual) => ({
  ...(await actual<PrepareModule>()),
  prepareBill: vi.fn(),
}));

const uid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const [A, B] = [uid(1), uid(2)];
const member = (id: string, name: string) => ({
  user: { id, name, avatarUrl: null, isPlaceholder: false, isDeleted: false },
  role: 'member' as const,
  joinedAt: '2026-11-01T00:00:00.000Z',
  leftAt: null,
});
const group: Group = {
  id: uid(9),
  kind: 'group',
  name: 'Goa Trip',
  emoji: null,
  currency: 'INR',
  createdAt: '2026-11-01T00:00:00.000Z',
  members: [member(A, 'Asha'), member(B, 'Bilal')],
  myRole: 'owner',
};
const filled: ExpenseDraft = {
  amountText: '1200',
  description: 'Dinner',
  occurredOn: '2026-11-10',
  notes: '',
  payers: { mode: 'single', userId: A },
  split: emptySplit([A, B]),
};
const photo: PreparedBill = {
  blob: new Blob([new Uint8Array(300)], { type: 'image/jpeg' }),
  contentType: 'image/jpeg',
  fileName: null,
  label: 'Photo of the bill',
};
const savedPdf: TransactionReceipt = {
  id: uid(50),
  contentType: 'application/pdf',
  byteLength: 120_000,
  fileName: 'Thalassa.pdf',
  deletedReason: null,
};

/** Each upload as a promise the test settles, with its progress callback. */
let uploads: {
  id: string;
  progress: (f: number) => void;
  resolve: () => void;
  reject: (e: unknown) => void;
}[];
let discard: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  uploads = [];
  vi.mocked(uploadBill).mockImplementation(
    (_group, id, _bill, progress) =>
      new Promise<void>((resolve, reject) => uploads.push({ id, progress, resolve, reject })),
  );
  vi.mocked(prepareBill).mockResolvedValue(photo);
  discard = vi.spyOn(api, 'discardReceipt').mockResolvedValue(undefined);
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(bills: React.ComponentProps<typeof ExpenseForm>['bills']) {
  const onSubmit = vi.fn<(body: UpdateExpense, draft: ExpenseDraft) => void>();
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ExpenseForm
        id={uid(99)}
        group={group}
        meId={A}
        minorUnits={2}
        symbol="₹"
        initial={filled}
        submitLabel="Save"
        bills={bills}
        onSubmit={onSubmit}
      />
    </QueryClientProvider>,
  );
  const save = () => screen.getAllByRole('button', { name: 'Save' })[0] as HTMLButtonElement;
  const attach = (name = 'IMG_1.jpg') =>
    user.upload(
      screen.getByLabelText('Bill: a photo or a PDF'),
      new File([new Uint8Array(10)], name, { type: 'image/jpeg' }),
    );
  const sent = () => onSubmit.mock.calls.at(-1)![0];
  return { user, save, attach, sent };
}

const bill = () => screen.getByRole('region', { name: 'Bill' });
const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('attaching a bill to a new expense', () => {
  it('uploads at once, with progress; Save waits, then sends the bill', async () => {
    const { user, save, attach, sent } = setup({ original: null, canAttach: true });
    expect(text(bill())).toContain('Attach bill');
    await attach();
    expect(uploads).toHaveLength(1);
    expect(save().disabled).toBe(true);
    expect(screen.getByText('Wait for the bill to finish uploading.')).toBeTruthy();

    uploads[0]!.progress(0.42);
    expect(await screen.findByText('Uploading… 42%')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');

    uploads[0]!.resolve();
    expect(await screen.findByText(/Uploaded/)).toBeTruthy();
    expect(save().disabled).toBe(false);
    await user.click(save());
    expect(sent().receiptId).toBe(uploads[0]!.id);
  });

  it('saves without one when none is attached', async () => {
    const { user, save, sent } = setup({ original: null, canAttach: true });
    await user.click(save());
    expect(sent()).not.toHaveProperty('receiptId');
  });

  it('retries a failed upload, or removes it to save without', async () => {
    const { user, save, attach, sent } = setup({ original: null, canAttach: true });
    await attach();
    uploads[0]!.reject(new Error('network'));
    // In the card, and announced.
    expect(await screen.findAllByText(/Check your connection and retry/)).toHaveLength(2);
    expect(save().disabled).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(uploads).toHaveLength(2);
    expect(uploads[1]!.id).toBe(uploads[0]!.id); // the same bill: the server replays it
    uploads[1]!.reject(new Error('network'));
    await screen.findByRole('button', { name: 'Retry' });

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(discard).toHaveBeenCalledWith(uploads[0]!.id);
    expect(text(bill())).toContain('Attach bill');
    await user.click(save());
    expect(sent()).not.toHaveProperty('receiptId');
  });

  it('replacing an upload deletes the first one', async () => {
    const { user, attach, save, sent } = setup({ original: null, canAttach: true });
    await attach();
    uploads[0]!.resolve();
    await screen.findByText(/Uploaded/);
    await attach('second.jpg');
    expect(discard).toHaveBeenCalledWith(uploads[0]!.id);
    uploads[1]!.resolve();
    await screen.findByText(/Uploaded/);
    await user.click(save());
    expect(sent().receiptId).toBe(uploads[1]!.id);
  });

  it('says why a file can’t be a bill, and attaches nothing', async () => {
    vi.mocked(prepareBill).mockRejectedValue(new BillProblem('This photo is too small to read.'));
    const { attach } = setup({ original: null, canAttach: true });
    await attach();
    expect((await screen.findByRole('alert')).textContent).toBe('This photo is too small to read.');
    expect(uploads).toHaveLength(0);
    expect(text(bill())).toContain('Attach bill');
  });

  it('isn’t offered when bills are off', () => {
    setup({ original: null, canAttach: false });
    expect(screen.queryByRole('region', { name: 'Bill' })).toBeNull();
  });
});

describe('the bill on an edit', () => {
  it('keeps the saved bill by leaving it out', async () => {
    const { user, save, sent } = setup({ original: savedPdf, canAttach: true });
    expect(text(bill())).toContain('Thalassa.pdf');
    await user.click(save());
    expect(sent()).not.toHaveProperty('receiptId');
  });

  it('removes it with null, without deleting anything until saved', async () => {
    const { user, save, sent } = setup({ original: savedPdf, canAttach: true });
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(discard).not.toHaveBeenCalled();
    await user.click(save());
    expect(sent().receiptId).toBeNull();
  });

  it('replaces it with a new upload', async () => {
    const { user, save, attach, sent } = setup({ original: savedPdf, canAttach: true });
    await attach();
    uploads[0]!.resolve();
    await screen.findByText(/Uploaded/);
    await user.click(save());
    expect(sent().receiptId).toBe(uploads[0]!.id);
  });

  it('says why a deleted bill is gone, and offers a new one', () => {
    setup({ original: { ...savedPdf, deletedReason: 'group_settled' }, canAttach: true });
    expect(text(bill())).toContain('This bill was deleted when everyone settled up.');
    expect(screen.getByRole('button', { name: 'Attach a new one' })).toBeTruthy();
  });

  it('still lets a saved bill be removed when bills are off', async () => {
    const { user, save, sent } = setup({ original: savedPdf, canAttach: false });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Replace' }).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await user.click(save());
    expect(sent().receiptId).toBeNull();
  });
});
