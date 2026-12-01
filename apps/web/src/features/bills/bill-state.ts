// The expense form's bill, without React (docs/plans/bill-upload.md): what's attached, how far an
// upload has got, and what the save sends for it.

import type {
  ReceiptContentType,
  ReceiptDeletedReason,
  TransactionReceipt,
} from '@fairshare/contracts';

/** A bill picked on this device and uploaded (or uploading) under its own ID. */
export type LocalBill = {
  id: string;
  contentType: ReceiptContentType;
  byteLength: number;
  fileName: string | null;
  label: string;
  /** A blob: URL of the photo for its thumbnail; PDFs have none. */
  previewUrl: string | null;
};

export type BillState =
  | { kind: 'none' }
  /** The expense's bill as saved (when editing), possibly deleted since. */
  | { kind: 'saved'; receipt: TransactionReceipt }
  | { kind: 'uploading'; bill: LocalBill; progress: number }
  | { kind: 'failed'; bill: LocalBill; message: string }
  | { kind: 'ready'; bill: LocalBill };

export type BillAction =
  | { type: 'uploading'; bill: LocalBill }
  | { type: 'progress'; id: string; fraction: number }
  | { type: 'uploaded'; id: string }
  | { type: 'failed'; id: string; message: string }
  | { type: 'removed' };

/** The bill a form opens with: the expense's, or one uploaded before a save the server refused. */
export function initialBill(original: TransactionReceipt | null, restored?: LocalBill): BillState {
  if (restored) return { kind: 'ready', bill: restored };
  return original ? { kind: 'saved', receipt: original } : { kind: 'none' };
}

/** The local bill in a state, if it has one. */
export const localOf = (state: BillState): LocalBill | null =>
  state.kind === 'uploading' || state.kind === 'failed' || state.kind === 'ready'
    ? state.bill
    : null;

export function billReducer(state: BillState, action: BillAction): BillState {
  switch (action.type) {
    case 'uploading':
      return { kind: 'uploading', bill: action.bill, progress: 0 };
    case 'removed':
      return { kind: 'none' };
    default: {
      // News of an upload that's since been replaced or removed changes nothing.
      const bill = localOf(state);
      if (!bill || bill.id !== action.id) return state;
      if (action.type === 'progress') {
        if (state.kind !== 'uploading') return state;
        return { ...state, progress: Math.min(1, Math.max(0, action.fraction)) };
      }
      if (action.type === 'uploaded') return { kind: 'ready', bill };
      return { kind: 'failed', bill, message: action.message };
    }
  }
}

/**
 * What a save sends for the bill, or null while it can't be saved (uploading or failed). A new
 * expense sends `receiptId` only with a bill. An edit leaves it out to keep the saved bill, sends
 * null to remove it, and another ID to attach or replace one.
 */
export function billField(
  state: BillState,
  original: TransactionReceipt | null,
): { receiptId?: string | null } | null {
  switch (state.kind) {
    case 'uploading':
    case 'failed':
      return null;
    case 'ready':
      return { receiptId: state.bill.id };
    case 'saved':
      return {};
    case 'none':
      return original ? { receiptId: null } : {};
  }
}

/** Why Save is off because of the bill, in the form's words; null when it isn't. */
export function billProblem(state: BillState, preparing: boolean): string | null {
  if (preparing || state.kind === 'uploading') return 'Wait for the bill to finish uploading.';
  if (state.kind === 'failed') return 'The bill didn’t upload. Retry it, or remove it to save.';
  return null;
}

/** Why a saved bill is gone, as "This bill was …". */
export const DELETED_BECAUSE: Record<ReceiptDeletedReason, string> = {
  expense_deleted: 'deleted with the expense',
  group_settled: 'deleted when everyone settled up',
  replaced: 'replaced',
  removed: 'removed',
  discarded: 'discarded',
  abandoned: 'never attached, so it was deleted',
};

/** "480 KB", "1.2 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** What a bill is called on screen: a PDF by its name, a photo as one. */
export const billLabel = (bill: { contentType: ReceiptContentType; fileName: string | null }) =>
  bill.contentType === 'application/pdf' ? (bill.fileName ?? 'Bill (PDF)') : 'Photo of the bill';
