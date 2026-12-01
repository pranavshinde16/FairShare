import { ApiError } from '@fairshare/api-client';
import type { TransactionReceipt } from '@fairshare/contracts';
import { queryOptions } from '@tanstack/react-query';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { errorMessage } from '../../lib/errors';
import { uuidv7 } from '../../lib/ids';
import {
  billField,
  billProblem,
  billReducer,
  initialBill,
  localOf,
  type BillState,
  type LocalBill,
} from './bill-state';
import { BillProblem, prepareBill, type PreparedBill } from './prepare';
import { uploadBill } from './upload';

/** Whether bills (and typed entry's AI) are on. Rarely changes: checked once per session or so. */
export const featuresQuery = queryOptions({
  queryKey: ['features'],
  queryFn: ({ signal }) => api.features(signal),
  staleTime: 30 * 60_000,
});

/**
 * Bills uploaded on this device and not yet known to be attached, by ID. A save the server refused
 * reopens the form with its bill from here (the save itself is optimistic: the form has closed).
 */
const uploaded = new Map<string, LocalBill>();

export const uploadedBills = {
  get: (id: string) => uploaded.get(id),
  forget(id: string) {
    const bill = uploaded.get(id);
    if (bill?.previewUrl) URL.revokeObjectURL(bill.previewUrl);
    uploaded.delete(id);
  },
};

/**
 * The expense form's bill: pick a file, and it's prepared and uploaded at once; then the save sends
 * `field` with the expense. `original` is the expense's bill when editing; `restoredId` an upload
 * from a refused save.
 */
export function useBill(groupId: string, original: TransactionReceipt | null, restoredId?: string) {
  const [state, dispatch] = useReducer(billReducer, undefined, () =>
    initialBill(original, restoredId ? uploadedBills.get(restoredId) : undefined),
  );
  const [preparing, setPreparing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The latest of each, read from callbacks that outlive a render.
  const current = useRef<BillState>(state);
  useEffect(() => {
    current.current = state;
  }, [state]);
  const pickCount = useRef(0);
  const upload = useRef<{ controller: AbortController; prepared: PreparedBill } | null>(null);

  const start = useCallback(
    (bill: LocalBill, prepared: PreparedBill) => {
      const controller = new AbortController();
      upload.current = { controller, prepared };
      dispatch({ type: 'uploading', bill });
      uploadBill(
        groupId,
        bill.id,
        prepared,
        (fraction) => dispatch({ type: 'progress', id: bill.id, fraction }),
        { signal: controller.signal },
      ).then(
        () => {
          uploaded.set(bill.id, bill);
          dispatch({ type: 'uploaded', id: bill.id });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          dispatch({
            type: 'failed',
            id: bill.id,
            message:
              error instanceof ApiError
                ? errorMessage(error)
                : 'The bill didn’t upload. Check your connection and retry.',
          });
        },
      );
    },
    [groupId],
  );

  /** Lets go of the bill picked here, if any: stops its upload and deletes it on the server. */
  const drop = useCallback(() => {
    const bill = localOf(current.current);
    if (!bill) return;
    upload.current?.controller.abort();
    upload.current = null;
    uploadedBills.forget(bill.id);
    if (bill.previewUrl) URL.revokeObjectURL(bill.previewUrl);
    // Not attached to anything yet. If it never reached the server, there's nothing to delete;
    // anything missed is deleted by the server after a day.
    api.discardReceipt(bill.id).catch(() => undefined);
  }, []);

  // Leaving the form stops an upload; one already uploaded stays for a refused save to reopen.
  useEffect(() => () => upload.current?.controller.abort(), []);

  return {
    state,
    preparing,
    notice,
    /** What the save sends for the bill; null while it can't be saved. */
    field: billField(state, original),
    problem: billProblem(state, preparing),
    original,

    pick: async (file: File) => {
      const pick = ++pickCount.current;
      setNotice(null);
      setPreparing(true);
      let prepared: PreparedBill;
      try {
        prepared = await prepareBill(file);
      } catch (error) {
        if (pick === pickCount.current) {
          setPreparing(false);
          setNotice(error instanceof BillProblem ? error.message : 'This file couldn’t be read.');
        }
        return;
      }
      // Another file was picked meanwhile.
      if (pick !== pickCount.current) return;
      setPreparing(false);
      drop();
      start(
        {
          id: uuidv7(),
          contentType: prepared.contentType,
          byteLength: prepared.blob.size,
          fileName: prepared.fileName,
          label: prepared.label,
          previewUrl:
            prepared.contentType === 'image/jpeg' ? URL.createObjectURL(prepared.blob) : null,
        },
        prepared,
      );
    },

    retry: () => {
      const now = current.current;
      if (now.kind === 'failed' && upload.current) start(now.bill, upload.current.prepared);
    },

    remove: () => {
      pickCount.current++;
      setPreparing(false);
      setNotice(null);
      drop();
      dispatch({ type: 'removed' });
    },
  };
}

export type BillControl = ReturnType<typeof useBill>;
