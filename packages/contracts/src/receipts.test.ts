import { describe, expect, it } from 'vitest';
import {
  CreateReceiptRequest,
  CreateReceiptResponse,
  Features,
  MAX_RECEIPT_BYTES,
  TransactionReceipt,
} from './receipts';
import { at, expectValid, rejectedPaths, uuid } from './testing/fixtures';
import { CreateExpense, ExpenseTransaction, UpdateExpense } from './transactions';
import { createExpense, expenseTransaction } from './testing/fixtures';

const photo = { id: uuid('500'), contentType: 'image/jpeg', byteLength: 480_000 };
const pdf = {
  id: uuid('501'),
  contentType: 'application/pdf',
  byteLength: 120_000,
  fileName: 'Amazon order 403-1234.pdf',
};

describe('CreateReceiptRequest', () => {
  it('takes a photo, or a PDF with its name, up to 5 MB', () => {
    expectValid(CreateReceiptRequest, photo);
    expectValid(CreateReceiptRequest, pdf);
    expectValid(CreateReceiptRequest, { ...photo, byteLength: MAX_RECEIPT_BYTES });
    expect(MAX_RECEIPT_BYTES).toBe(5_242_880);
  });

  it('refuses another type, a size out of range, a photo with a name, or a path for a name', () => {
    expect(rejectedPaths(CreateReceiptRequest, { ...photo, contentType: 'image/png' })).toEqual([
      'contentType',
    ]);
    expect(
      rejectedPaths(CreateReceiptRequest, { ...photo, byteLength: MAX_RECEIPT_BYTES + 1 }),
    ).toEqual(['byteLength']);
    expect(rejectedPaths(CreateReceiptRequest, { ...photo, byteLength: 0 })).toEqual([
      'byteLength',
    ]);
    expect(rejectedPaths(CreateReceiptRequest, { ...photo, fileName: 'x.jpg' })).toEqual([
      'fileName',
    ]);
    for (const fileName of [
      '../etc/passwd',
      'a\\b.pdf',
      'bad\u0000name.pdf',
      '',
      'x'.repeat(121),
    ]) {
      expect(new Set(rejectedPaths(CreateReceiptRequest, { ...pdf, fileName }))).toEqual(
        new Set(['fileName']),
      );
    }
    expect(rejectedPaths(CreateReceiptRequest, { ...photo, url: 'x' })).toEqual(['']);
  });

  it('trims a PDF’s name', () => {
    expect(expectValid(CreateReceiptRequest, { ...pdf, fileName: '  bill.pdf ' }).fileName).toBe(
      'bill.pdf',
    );
  });
});

describe('a bill on an expense', () => {
  const receipt = {
    id: uuid('500'),
    contentType: 'image/jpeg',
    byteLength: 480_000,
    fileName: null,
    deletedReason: null,
  };

  it('is a summary on the expense, with why its file was deleted', () => {
    expectValid(ExpenseTransaction, { ...expenseTransaction, receipt });
    expectValid(TransactionReceipt, { ...receipt, deletedReason: 'group_settled' });
    expect(rejectedPaths(TransactionReceipt, { ...receipt, deletedReason: 'lost' })).toEqual([
      'deletedReason',
    ]);
  });

  it('is attached on create by ID, and on edit kept, removed or replaced', () => {
    expectValid(CreateExpense, { ...createExpense, receiptId: uuid('500') });
    expect(rejectedPaths(CreateExpense, { ...createExpense, receiptId: null })).toEqual([
      'receiptId',
    ]);
    const { id: _, ...edit } = createExpense;
    expect(expectValid(UpdateExpense, edit).receiptId).toBeUndefined();
    expect(expectValid(UpdateExpense, { ...edit, receiptId: null }).receiptId).toBeNull();
    expectValid(UpdateExpense, { ...edit, receiptId: uuid('501') });
  });

  it('answers a create with where to upload, or with nothing once it’s attached', () => {
    const upload = {
      url: 'https://bucket.example/incoming/r1?X-Amz-Signature=abc',
      headers: { 'Content-Type': 'image/jpeg' },
      expiresAt: at,
    };
    expectValid(CreateReceiptResponse, { receipt, upload });
    expectValid(CreateReceiptResponse, { receipt, upload: null });
    expect(expectValid(Features, { receipts: true, typedAi: false })).toEqual({
      receipts: true,
      typedAi: false,
    });
  });
});
