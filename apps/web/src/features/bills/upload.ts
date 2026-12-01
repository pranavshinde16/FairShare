// Uploading a bill (docs/plans/bill-upload.md): the server makes a bill waiting for its file and a
// presigned URL; the browser PUTs the file straight to the bucket, with progress. Attaching it to
// the expense happens when the expense is saved.

import type { CreateReceiptRequest, CreateReceiptResponse } from '@fairshare/contracts';
import { api } from '../../lib/api';
import type { PreparedBill } from './prepare';

/** The bucket refused or never got the file; the bill itself is still fine to retry. */
export class UploadFailed extends Error {
  override readonly name = 'UploadFailed';
  constructor(readonly status: number) {
    super(status === 0 ? 'The upload was interrupted.' : `The bucket answered ${status}.`);
  }
}

export type PutFile = (
  url: string,
  headers: Record<string, string>,
  body: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
) => Promise<void>;

export type UploadDeps = {
  create: (groupId: string, body: CreateReceiptRequest) => Promise<CreateReceiptResponse>;
  put: PutFile;
};

const defaults: UploadDeps = {
  create: (groupId, body) => api.createReceipt(groupId, body),
  put: (...args) => xhrPut(...args),
};

/**
 * Starts the bill `id` in the group and uploads its file. A retry with the same ID is the same bill
 * (the server replays it with a fresh URL), so one failed PUT is tried again before giving up.
 * Throws the API's error, or UploadFailed.
 */
export async function uploadBill(
  groupId: string,
  id: string,
  bill: PreparedBill,
  onProgress: (fraction: number) => void,
  { signal, deps = defaults }: { signal?: AbortSignal; deps?: UploadDeps } = {},
): Promise<void> {
  const body: CreateReceiptRequest = {
    id,
    contentType: bill.contentType,
    byteLength: bill.blob.size,
    ...(bill.fileName !== null && { fileName: bill.fileName }),
  };
  for (let attempt = 1; ; attempt++) {
    const { upload } = await deps.create(groupId, body);
    // No URL: it's already attached or deleted, which a new bill never is.
    if (!upload) throw new UploadFailed(409);
    try {
      await deps.put(upload.url, upload.headers, bill.blob, onProgress, signal);
      onProgress(1);
      return;
    } catch (error) {
      if (attempt >= 2 || signal?.aborted || !(error instanceof UploadFailed)) throw error;
      onProgress(0);
    }
  }
}

/** A PUT with upload progress, which fetch can't report. */
export function xhrPut(
  url: string,
  headers: Record<string, string>,
  body: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) {
      // The browser sets the length from the body, and refuses it as a header.
      if (name.toLowerCase() !== 'content-length') xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new UploadFailed(xhr.status));
    xhr.onerror = () => reject(new UploadFailed(0));
    xhr.onabort = () => reject(new DOMException('The upload was cancelled.', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}
