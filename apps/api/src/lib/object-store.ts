// Expense bills (photos and PDFs) in an S3-compatible bucket (docs/plans/bill-upload.md): Cloudflare
// R2 in production, SeaweedFS from docker-compose.yml locally, and an in-memory store in tests. Browsers upload
// straight to the bucket with a presigned PUT; the server only checks, reads, copies and deletes.

import { AwsClient, AwsV4Signer } from 'aws4fetch';

export type StorageConfig = {
  /** The S3 API's origin, e.g. https://<account id>.r2.cloudflarestorage.com. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
};

export type PresignedPut = {
  url: string;
  /** Send exactly these with the PUT. The browser adds Content-Length itself; it's signed too. */
  headers: Record<string, string>;
  expiresAt: Date;
};

export type StoredObject = { contentLength: number; contentType: string | null };

export interface ObjectStore {
  /** Where browsers send uploads: the CSP's connect-src allows it. */
  readonly uploadOrigin: string;
  /** A URL that accepts one PUT of exactly this type and length, until it expires. */
  presignPut(input: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
    now?: Date;
  }): Promise<PresignedPut>;
  /** The object's size and type, or null if there's none. */
  head(key: string): Promise<StoredObject | null>;
  /** The object's bytes, or null if there's none. */
  get(key: string): Promise<Uint8Array | null>;
  /** Copies within the bucket. The source must exist. */
  copy(from: string, to: string): Promise<void>;
  /** Deletes the object. Deleting one that's already gone succeeds, so retries are safe. */
  delete(key: string): Promise<void>;
}

/** A request the bucket refused or failed. Carries the status, never the response body. */
export class StorageError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
  ) {
    super(`Object storage ${operation} failed with HTTP ${status}`);
    this.name = 'StorageError';
  }
}

/** Keys are ours (e.g. incoming/<uuid>.jpg): plain characters only, so nothing needs escaping. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

function assertKey(key: string): string {
  if (!KEY.test(key) || key.length > 512) throw new Error(`Invalid object key: ${key}`);
  return key;
}

/** S3's timestamp format for signing, e.g. 20261118T061503Z. */
const amzDate = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, '');

const TIMEOUT_MS = 10_000;
const GET_TIMEOUT_MS = 30_000;

/**
 * The bucket over the S3 API, signed with SigV4 (aws4fetch). Path-style URLs
 * (endpoint/bucket/key), which both R2 and SeaweedFS accept, so the upload origin is the endpoint.
 */
export class S3ObjectStore implements ObjectStore {
  readonly #client: AwsClient;

  constructor(
    readonly config: StorageConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.#client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: 's3',
      region: config.region,
      // aws4fetch retries 5xx itself, up to 10 times by default; jobs have their own retries.
      retries: 1,
    });
  }

  /** Where browsers send uploads: the CSP's connect-src and the bucket's CORS depend on it. */
  get uploadOrigin(): string {
    return new URL(this.config.endpoint).origin;
  }

  #url(key: string): string {
    return `${this.uploadOrigin}/${this.config.bucket}/${assertKey(key)}`;
  }

  async presignPut({
    key,
    contentType,
    contentLength,
    expiresInSeconds,
    now = new Date(),
  }: Parameters<ObjectStore['presignPut']>[0]): Promise<PresignedPut> {
    const url = new URL(this.#url(key));
    url.searchParams.set('X-Amz-Expires', String(expiresInSeconds));
    // Signed in the query string, with every header: without allHeaders aws4fetch signs only the
    // host, and a Request would drop Content-Length. Then any type and size would be accepted
    // (found in R0). Signed directly, the bucket refuses a body of another type or length.
    const signer = new AwsV4Signer({
      url: url.toString(),
      method: 'PUT',
      headers: { 'content-type': contentType, 'content-length': String(contentLength) },
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      service: 's3',
      region: this.config.region,
      datetime: amzDate(now),
      signQuery: true,
      allHeaders: true,
    });
    const signed = await signer.sign();
    return {
      url: signed.url.toString(),
      headers: { 'Content-Type': contentType },
      expiresAt: new Date(now.getTime() + expiresInSeconds * 1000),
    };
  }

  async #send(url: string, init: RequestInit, timeoutMs = TIMEOUT_MS) {
    const request = await this.#client.sign(url, init);
    return this.fetchImpl(request, { signal: AbortSignal.timeout(timeoutMs) });
  }

  async head(key: string): Promise<StoredObject | null> {
    const res = await this.#send(this.#url(key), { method: 'HEAD' });
    if (res.status === 404) return null;
    if (!res.ok) throw new StorageError('head', res.status);
    return {
      contentLength: Number(res.headers.get('content-length')),
      contentType: res.headers.get('content-type'),
    };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const res = await this.#send(this.#url(key), { method: 'GET' }, GET_TIMEOUT_MS);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new StorageError('get', res.status);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async copy(from: string, to: string): Promise<void> {
    const res = await this.#send(this.#url(to), {
      method: 'PUT',
      headers: { 'x-amz-copy-source': `/${this.config.bucket}/${assertKey(from)}` },
    });
    // S3 can answer a copy with 200 and an error in the body.
    const body = await res.text();
    if (!res.ok || body.includes('<Error>'))
      throw new StorageError('copy', res.ok ? 500 : res.status);
  }

  async delete(key: string): Promise<void> {
    const res = await this.#send(this.#url(key), { method: 'DELETE' });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new StorageError('delete', res.status);
  }
}

/** The whole store in memory, for tests. `put` stands in for the browser's upload. */
export class MemoryObjectStore implements ObjectStore {
  readonly uploadOrigin = 'https://storage.test';
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

  put(key: string, bytes: Uint8Array, contentType = 'image/jpeg'): void {
    this.objects.set(assertKey(key), { bytes, contentType });
  }

  presignPut({
    key,
    contentType,
    contentLength,
    expiresInSeconds,
    now = new Date(),
  }: Parameters<ObjectStore['presignPut']>[0]): Promise<PresignedPut> {
    const url = new URL(`${this.uploadOrigin}/${assertKey(key)}`);
    url.searchParams.set('length', String(contentLength));
    return Promise.resolve({
      url: url.toString(),
      headers: { 'Content-Type': contentType },
      expiresAt: new Date(now.getTime() + expiresInSeconds * 1000),
    });
  }

  head(key: string): Promise<StoredObject | null> {
    const object = this.objects.get(assertKey(key));
    return Promise.resolve(
      object ? { contentLength: object.bytes.byteLength, contentType: object.contentType } : null,
    );
  }

  get(key: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.objects.get(assertKey(key))?.bytes ?? null);
  }

  copy(from: string, to: string): Promise<void> {
    const object = this.objects.get(assertKey(from));
    if (!object) return Promise.reject(new StorageError('copy', 404));
    this.objects.set(assertKey(to), object);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.objects.delete(assertKey(key));
    return Promise.resolve();
  }
}

/** The configured bucket, or null when storage for bills isn't set up. */
export function objectStoreFromEnv(env: {
  STORAGE_ENDPOINT?: string;
  STORAGE_BUCKET?: string;
  STORAGE_ACCESS_KEY_ID?: string;
  STORAGE_SECRET_ACCESS_KEY?: string;
  STORAGE_REGION: string;
}): S3ObjectStore | null {
  const {
    STORAGE_ENDPOINT: endpoint,
    STORAGE_BUCKET: bucket,
    STORAGE_ACCESS_KEY_ID: accessKeyId,
    STORAGE_SECRET_ACCESS_KEY: secretAccessKey,
    STORAGE_REGION: region,
  } = env;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return new S3ObjectStore({ endpoint, bucket, accessKeyId, secretAccessKey, region });
}
