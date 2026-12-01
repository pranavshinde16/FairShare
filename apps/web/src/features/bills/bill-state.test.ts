// The expense form's bill without React: the states an upload goes through, and what the save
// sends for each, on a new expense and on an edit.

import type { TransactionReceipt } from '@fairshare/contracts';
import { describe, expect, it } from 'vitest';
import {
  billField,
  billLabel,
  billProblem,
  billReducer,
  formatBytes,
  initialBill,
  type BillState,
  type LocalBill,
} from './bill-state';

const local = (id: string): LocalBill => ({
  id,
  contentType: 'image/jpeg',
  byteLength: 300_000,
  fileName: null,
  label: 'Photo of the bill',
  previewUrl: 'blob:x',
});
const saved: TransactionReceipt = {
  id: 'r-saved',
  contentType: 'application/pdf',
  byteLength: 1_200_000,
  fileName: 'Thalassa.pdf',
  deletedReason: null,
};

describe('the bill state', () => {
  it('opens with the expense’s bill, a refused save’s upload, or none', () => {
    expect(initialBill(null)).toEqual({ kind: 'none' });
    expect(initialBill(saved)).toEqual({ kind: 'saved', receipt: saved });
    expect(initialBill(saved, local('r1'))).toEqual({ kind: 'ready', bill: local('r1') });
  });

  it('goes from uploading, with progress, to ready or failed', () => {
    let state = billReducer({ kind: 'none' }, { type: 'uploading', bill: local('r1') });
    expect(state).toEqual({ kind: 'uploading', bill: local('r1'), progress: 0 });
    state = billReducer(state, { type: 'progress', id: 'r1', fraction: 0.4 });
    expect(state).toMatchObject({ progress: 0.4 });
    state = billReducer(state, { type: 'progress', id: 'r1', fraction: 7 });
    expect(state).toMatchObject({ progress: 1 });
    expect(billReducer(state, { type: 'uploaded', id: 'r1' })).toEqual({
      kind: 'ready',
      bill: local('r1'),
    });
    const failed = billReducer(state, { type: 'failed', id: 'r1', message: 'No connection.' });
    expect(failed).toEqual({ kind: 'failed', bill: local('r1'), message: 'No connection.' });
    // Progress only moves an upload.
    expect(billReducer(failed, { type: 'progress', id: 'r1', fraction: 0.5 })).toBe(failed);
    expect(billReducer(failed, { type: 'removed' })).toEqual({ kind: 'none' });
  });

  it('ignores news of an upload that was replaced or removed', () => {
    const now: BillState = { kind: 'uploading', bill: local('r2'), progress: 0.1 };
    expect(billReducer(now, { type: 'uploaded', id: 'r1' })).toBe(now);
    expect(billReducer(now, { type: 'failed', id: 'r1', message: 'x' })).toBe(now);
    expect(billReducer(now, { type: 'progress', id: 'r1', fraction: 1 })).toBe(now);
    const none: BillState = { kind: 'none' };
    expect(billReducer(none, { type: 'uploaded', id: 'r1' })).toBe(none);
  });

  it('sends a new expense’s bill only once it’s uploaded', () => {
    expect(billField({ kind: 'none' }, null)).toEqual({});
    expect(billField({ kind: 'ready', bill: local('r1') }, null)).toEqual({ receiptId: 'r1' });
    expect(billField({ kind: 'uploading', bill: local('r1'), progress: 0 }, null)).toBeNull();
    expect(billField({ kind: 'failed', bill: local('r1'), message: 'x' }, null)).toBeNull();
  });

  it('on an edit, keeps the saved bill by leaving it out, removes with null, replaces with an ID', () => {
    expect(billField({ kind: 'saved', receipt: saved }, saved)).toEqual({});
    expect(billField({ kind: 'none' }, saved)).toEqual({ receiptId: null });
    expect(billField({ kind: 'ready', bill: local('r1') }, saved)).toEqual({ receiptId: 'r1' });
  });

  it('says why Save waits for the bill', () => {
    expect(billProblem({ kind: 'none' }, true)).toBe('Wait for the bill to finish uploading.');
    expect(billProblem({ kind: 'uploading', bill: local('r1'), progress: 0 }, false)).toBe(
      'Wait for the bill to finish uploading.',
    );
    expect(billProblem({ kind: 'failed', bill: local('r1'), message: 'x' }, false)).toContain(
      'didn’t upload',
    );
    expect(billProblem({ kind: 'ready', bill: local('r1') }, false)).toBeNull();
    expect(billProblem({ kind: 'saved', receipt: saved }, false)).toBeNull();
  });

  it('names and sizes bills', () => {
    expect(billLabel(saved)).toBe('Thalassa.pdf');
    expect(billLabel({ contentType: 'application/pdf', fileName: null })).toBe('Bill (PDF)');
    expect(billLabel({ contentType: 'image/jpeg', fileName: null })).toBe('Photo of the bill');
    expect(formatBytes(900)).toBe('900 B');
    expect(formatBytes(480_000)).toBe('469 KB');
    expect(formatBytes(1_200_000)).toBe('1.1 MB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(12 * 1024 * 1024)).toBe('12 MB');
  });
});
