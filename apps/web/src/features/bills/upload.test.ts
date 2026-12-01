// Uploading a bill: what's asked of the server, the PUT to the URL it gives, and one retry with a
// fresh URL when the bucket refuses or the connection drops.

import { ApiError } from '@fairshare/api-client';
import type { CreateReceiptResponse } from '@fairshare/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { PreparedBill } from './prepare';
import { UploadFailed, uploadBill, type UploadDeps } from './upload';

const GROUP = '01900000-0000-7000-8000-000000000009';
const ID = '01900000-0000-7000-8000-000000000042';
const photo: PreparedBill = {
  blob: new Blob([new Uint8Array(1234)], { type: 'image/jpeg' }),
  contentType: 'image/jpeg',
  fileName: null,
  label: 'Photo of the bill',
};
const answer = (url: string | null): CreateReceiptResponse => ({
  receipt: {
    id: ID,
    contentType: 'image/jpeg',
    byteLength: 1234,
    fileName: null,
    deletedReason: null,
  },
  upload: url
    ? { url, headers: { 'content-type': 'image/jpeg' }, expiresAt: '2026-12-01T00:05:00.000Z' }
    : null,
});

function deps(puts: (() => Promise<void>)[]) {
  let n = 0;
  const create = vi.fn<UploadDeps['create']>(() =>
    Promise.resolve(answer(`https://bucket/${++n}`)),
  );
  const put = vi.fn<UploadDeps['put']>((_url, _headers, _body, onProgress) => {
    onProgress(0.5);
    return puts.shift()!();
  });
  return { create, put };
}

describe('uploading a bill', () => {
  it('starts the bill, then PUTs the file to the URL it was given', async () => {
    const d = deps([() => Promise.resolve()]);
    const progress = vi.fn();
    await uploadBill(GROUP, ID, photo, progress, { deps: d });
    expect(d.create).toHaveBeenCalledWith(GROUP, {
      id: ID,
      contentType: 'image/jpeg',
      byteLength: 1234,
    });
    expect(d.put.mock.calls[0]!.slice(0, 3)).toEqual([
      'https://bucket/1',
      { 'content-type': 'image/jpeg' },
      photo.blob,
    ]);
    expect(progress.mock.calls).toEqual([[0.5], [1]]);
  });

  it('sends a PDF’s name', async () => {
    const d = deps([() => Promise.resolve()]);
    const pdf: PreparedBill = { ...photo, contentType: 'application/pdf', fileName: 'Bill.pdf' };
    await uploadBill(GROUP, ID, pdf, () => undefined, { deps: d });
    expect(d.create.mock.calls[0]![1]).toMatchObject({ fileName: 'Bill.pdf' });
  });

  it('tries once more with a fresh URL, then gives up', async () => {
    const once = deps([() => Promise.reject(new UploadFailed(403)), () => Promise.resolve()]);
    await uploadBill(GROUP, ID, photo, () => undefined, { deps: once });
    expect(once.create).toHaveBeenCalledTimes(2);
    expect(once.put.mock.calls.map((c) => c[0])).toEqual(['https://bucket/1', 'https://bucket/2']);

    const twice = deps([
      () => Promise.reject(new UploadFailed(0)),
      () => Promise.reject(new UploadFailed(0)),
    ]);
    await expect(uploadBill(GROUP, ID, photo, () => undefined, { deps: twice })).rejects.toThrow(
      UploadFailed,
    );
    expect(twice.put).toHaveBeenCalledTimes(2);
  });

  it('doesn’t retry what retrying won’t fix: the server’s refusal, or a cancel', async () => {
    const refused = {
      create: vi.fn(() => Promise.reject(new ApiError(429, 'RATE_LIMITED', 'Slow down'))),
      put: vi.fn(),
    };
    await expect(uploadBill(GROUP, ID, photo, () => undefined, { deps: refused })).rejects.toThrow(
      ApiError,
    );
    expect(refused.put).not.toHaveBeenCalled();

    const controller = new AbortController();
    const cancelled = deps([
      () => {
        controller.abort();
        return Promise.reject(new UploadFailed(0));
      },
    ]);
    await expect(
      uploadBill(GROUP, ID, photo, () => undefined, { deps: cancelled, signal: controller.signal }),
    ).rejects.toThrow(UploadFailed);
    expect(cancelled.create).toHaveBeenCalledTimes(1);
  });

  it('stops when the server has no URL to give (the bill is already attached or deleted)', async () => {
    const d = { create: vi.fn(() => Promise.resolve(answer(null))), put: vi.fn() };
    await expect(uploadBill(GROUP, ID, photo, () => undefined, { deps: d })).rejects.toThrow(
      UploadFailed,
    );
    expect(d.put).not.toHaveBeenCalled();
  });
});
