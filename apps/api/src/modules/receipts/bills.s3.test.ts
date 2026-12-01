// One bill through the real pieces: the app, and SeaweedFS (docker-compose.yml) as the bucket. The
// upload goes to the presigned URL exactly as a browser sends it; then the bill is attached, served,
// and deleted with its expense.

import { CreateReceiptResponse, ExpenseTransaction, Group } from '@fairshare/contracts';
import { AwsClient } from 'aws4fetch';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../../lib/ids';
import { S3ObjectStore } from '../../lib/object-store';
import { integrationApp } from '../../testing/integration';
import { incomingKey, keptKey } from './bills';

const endpoint = process.env.TEST_STORAGE_ENDPOINT ?? 'http://localhost:8333';
const credentials = { accessKeyId: 'fairshare', secretAccessKey: 'fairshare-local-only' };
const bucket = `fairshare-test-${randomBytes(4).toString('hex')}`;
const admin = new AwsClient({ ...credentials, service: 's3', region: 'auto', retries: 0 });
const store = new S3ObjectStore({ endpoint, bucket, region: 'auto', ...credentials });
const ctx = await integrationApp({ store, receiptLimiter: { consume: () => ({ allowed: true }) } });

const PHOTO = new Uint8Array(
  readFileSync(new URL('../../../../../e2e/fixtures/receipts/thalassa.jpg', import.meta.url)),
);

beforeAll(async () => {
  expect((await admin.fetch(`${endpoint}/${bucket}`, { method: 'PUT' })).status).toBe(200);
});
afterAll(async () => {
  await ctx.drop();
  await admin.fetch(`${endpoint}/${bucket}`, { method: 'DELETE' });
});

describe('a bill through the bucket', () => {
  it('uploads, attaches, is served, and is deleted with its expense', async () => {
    const asha = await ctx.person('asha@example.com');
    const groupId = Group.parse(
      (
        await ctx.call(asha, 'POST', '/api/v1/groups', {
          id: uuidv7(),
          name: 'Goa',
          currency: 'INR',
        })
      ).body,
    ).id;
    const id = uuidv7();
    const created = await ctx.call(asha, 'POST', `/api/v1/groups/${groupId}/receipts`, {
      id,
      contentType: 'image/jpeg',
      byteLength: PHOTO.length,
    });
    const { upload } = CreateReceiptResponse.parse(created.body);

    // As the browser does: the URL and headers it was given, the photo as the body.
    const put = await fetch(upload!.url, { method: 'PUT', headers: upload!.headers, body: PHOTO });
    expect(put.status).toBe(200);

    const saved = await ctx.call(asha, 'POST', `/api/v1/groups/${groupId}/expenses`, {
      id: uuidv7(),
      description: 'Thalassa',
      amount: 310_700,
      currency: 'INR',
      occurredOn: '2026-11-14',
      payers: [{ userId: asha.id, amount: 310_700 }],
      split: { method: 'equal', participants: [asha.id] },
      receiptId: id,
    });
    expect(saved.status).toBe(201);
    const expense = ExpenseTransaction.parse(saved.body);
    expect(expense.receipt?.id).toBe(id);
    expect(await store.head(keptKey(id))).toEqual({
      contentLength: PHOTO.length,
      contentType: 'image/jpeg',
    });
    expect(await store.head(incomingKey(id))).toBeNull();

    const served = await ctx.request(`/api/v1/receipts/${id}/file`, { cookie: asha.cookie });
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PHOTO);

    const deleted = await ctx.request(`/api/v1/transactions/${expense.id}`, {
      method: 'DELETE',
      cookie: asha.cookie,
      headers: { 'If-Match': '"1"' },
    });
    expect(deleted.status).toBe(200);
    expect(await store.head(keptKey(id))).toBeNull();
  });
});
