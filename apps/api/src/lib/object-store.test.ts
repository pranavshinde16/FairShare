// The object store against real S3: SeaweedFS from docker-compose.yml (`pnpm db:up`), in a bucket of
// its own that's removed afterwards. CI starts the same container. The in-memory store is checked
// at the end.

import { AwsClient } from 'aws4fetch';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryObjectStore, objectStoreFromEnv, S3ObjectStore, StorageError } from './object-store';

/** The local container's credentials (docker/seaweedfs/s3.json): not a secret. */
const endpoint = process.env.TEST_STORAGE_ENDPOINT ?? 'http://localhost:8333';
const credentials = { accessKeyId: 'fairshare', secretAccessKey: 'fairshare-local-only' };
const bucket = `fairshare-test-${randomBytes(4).toString('hex')}`;
const admin = new AwsClient({ ...credentials, service: 's3', region: 'auto', retries: 0 });
const store = new S3ObjectStore({ endpoint, bucket, region: 'auto', ...credentials });

beforeAll(async () => {
  let res: Response;
  try {
    res = await admin.fetch(`${endpoint}/${bucket}`, { method: 'PUT' });
  } catch (cause) {
    throw new Error(`Can't reach object storage at ${endpoint}. Start it with \`pnpm db:up\`.`, {
      cause,
    });
  }
  expect(res.status).toBe(200);
});

afterAll(async () => {
  for (const key of ['a.jpg', 'kept/a.jpg', 'incoming/b.jpg']) await store.delete(key);
  await admin.fetch(`${endpoint}/${bucket}`, { method: 'DELETE' });
});

const jpeg = (n: number) => new Uint8Array(n).fill(0xd8);

/** Uploads as a browser would: the URL and headers it was given, its own body. */
const upload = (url: string, headers: Record<string, string>, body: Uint8Array) =>
  fetch(url, { method: 'PUT', headers, body });

describe('S3ObjectStore, against SeaweedFS', () => {
  it('takes an upload of exactly the signed type and length, then reads it back', async () => {
    const put = await store.presignPut({
      key: 'a.jpg',
      contentType: 'image/jpeg',
      contentLength: 1000,
      expiresInSeconds: 300,
    });
    expect(put.headers).toEqual({ 'Content-Type': 'image/jpeg' });
    expect(new URL(put.url).origin).toBe(store.uploadOrigin);
    expect(new URL(put.url).searchParams.get('X-Amz-SignedHeaders')).toBe(
      'content-length;content-type;host',
    );
    expect((await upload(put.url, put.headers, jpeg(1000))).status).toBe(200);

    expect(await store.head('a.jpg')).toEqual({ contentLength: 1000, contentType: 'image/jpeg' });
    expect(await store.get('a.jpg')).toEqual(jpeg(1000));
  });

  it('refuses another length, another type, or an expired URL', async () => {
    const sign = (now?: Date) =>
      store.presignPut({
        key: 'incoming/b.jpg',
        contentType: 'image/jpeg',
        contentLength: 1000,
        expiresInSeconds: 300,
        now,
      });
    const longer = await sign();
    expect((await upload(longer.url, longer.headers, jpeg(2000))).status).toBe(403);
    const png = await sign();
    expect((await upload(png.url, { 'Content-Type': 'image/png' }, jpeg(1000))).status).toBe(403);
    const expired = await sign(new Date(Date.now() - 10 * 60_000));
    expect((await upload(expired.url, expired.headers, jpeg(1000))).status).toBe(403);
    expect(await store.head('incoming/b.jpg')).toBeNull();
  });

  it('copies, then deletes, and deleting again still succeeds', async () => {
    await store.copy('a.jpg', 'kept/a.jpg');
    expect(await store.get('kept/a.jpg')).toEqual(jpeg(1000));
    await store.delete('kept/a.jpg');
    expect(await store.head('kept/a.jpg')).toBeNull();
    await expect(store.delete('kept/a.jpg')).resolves.toBeUndefined();
  });

  it('answers null for a missing object, and fails a copy from one', async () => {
    expect(await store.head('missing.jpg')).toBeNull();
    expect(await store.get('missing.jpg')).toBeNull();
    await expect(store.copy('missing.jpg', 'kept/missing.jpg')).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it('reports a refused request by its status, never its body', async () => {
    const wrong = new S3ObjectStore({
      endpoint,
      bucket,
      region: 'auto',
      accessKeyId: 'fairshare',
      secretAccessKey: 'not-the-secret',
    });
    const err = await wrong.head('a.jpg').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err).toMatchObject({ operation: 'head', status: 403 });
    await expect(wrong.get('a.jpg')).rejects.toMatchObject({ operation: 'get', status: 403 });
    await expect(wrong.delete('a.jpg')).rejects.toMatchObject({ operation: 'delete' });
  });

  it('lets browsers upload from the app’s origin only (the container’s CORS)', async () => {
    const put = await store.presignPut({
      key: 'incoming/b.jpg',
      contentType: 'image/jpeg',
      contentLength: 10,
      expiresInSeconds: 300,
    });
    const preflight = (origin: string) =>
      fetch(put.url, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'content-type',
        },
      });
    const allowed = await preflight('http://localhost:5173');
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect((await preflight('https://elsewhere.example')).status).toBe(403);
  });

  it('refuses a key that would need escaping', async () => {
    for (const key of ['../a.jpg', 'a b.jpg', '/a.jpg', 'a//b.jpg', 'incoming/']) {
      await expect(store.head(key)).rejects.toThrow(/Invalid object key/);
    }
  });
});

describe('objectStoreFromEnv', () => {
  it('is null until storage is configured', () => {
    expect(objectStoreFromEnv({ STORAGE_REGION: 'auto' })).toBeNull();
    const configured = objectStoreFromEnv({
      STORAGE_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
      STORAGE_BUCKET: 'receipts',
      STORAGE_ACCESS_KEY_ID: 'id',
      STORAGE_SECRET_ACCESS_KEY: 'secret',
      STORAGE_REGION: 'auto',
    });
    expect(configured?.uploadOrigin).toBe('https://account.r2.cloudflarestorage.com');
  });
});

describe('MemoryObjectStore', () => {
  it('behaves like the bucket', async () => {
    const memory = new MemoryObjectStore();
    const now = new Date('2026-11-18T10:00:00Z');
    const put = await memory.presignPut({
      key: 'incoming/a.jpg',
      contentType: 'image/jpeg',
      contentLength: 3,
      expiresInSeconds: 300,
      now,
    });
    expect(put.expiresAt).toEqual(new Date('2026-11-18T10:05:00Z'));
    expect(await memory.head('incoming/a.jpg')).toBeNull();
    memory.put('incoming/a.jpg', jpeg(3));
    expect(await memory.head('incoming/a.jpg')).toEqual({
      contentLength: 3,
      contentType: 'image/jpeg',
    });
    await memory.copy('incoming/a.jpg', 'kept/a.jpg');
    await memory.delete('incoming/a.jpg');
    await memory.delete('incoming/a.jpg');
    expect(await memory.get('incoming/a.jpg')).toBeNull();
    expect(await memory.get('kept/a.jpg')).toEqual(jpeg(3));
    await expect(memory.copy('missing.jpg', 'x.jpg')).rejects.toBeInstanceOf(StorageError);
  });
});
