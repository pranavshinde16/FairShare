// @vitest-environment jsdom
// Making a picked file into a bill: PDFs as they are (within 5 MB), photos decoded with their
// orientation, scaled by core's rule and saved again as a JPEG; everything else refused with a
// reason. The browser's decoder and canvas are stubbed: jsdom has neither.

import { MAX_RECEIPT_BYTES } from '@fairshare/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BillProblem, cleanFileName, prepareBill } from './prepare';

afterEach(() => {
  vi.unstubAllGlobals();
});

const file = (name: string, type: string, size: number) =>
  new File([new Uint8Array(size)], name, { type });

/** A decoder that sees a w×h picture, and a canvas that encodes it as `bytes` bytes. */
function stubBrowser(width: number, height: number, bytes = 200_000) {
  const close = vi.fn();
  const createImageBitmap = vi.fn(() => Promise.resolve({ width, height, close }));
  const drawn: number[][] = [];
  class OffscreenCanvas {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext() {
      return {
        imageSmoothingQuality: 'low',
        drawImage: (_img: unknown, ...rest: number[]) => drawn.push(rest),
      };
    }
    convertToBlob(options: { type: string; quality: number }) {
      return Promise.resolve(new Blob([new Uint8Array(bytes)], { type: options.type }));
    }
  }
  vi.stubGlobal('createImageBitmap', createImageBitmap);
  vi.stubGlobal('OffscreenCanvas', OffscreenCanvas);
  return { createImageBitmap, close, drawn };
}

describe('preparing a PDF', () => {
  it('goes as it is, with a cleaned name', async () => {
    const pdf = file('Thalassa bill.pdf', 'application/pdf', 40_000);
    await expect(prepareBill(pdf)).resolves.toEqual({
      blob: pdf,
      contentType: 'application/pdf',
      fileName: 'Thalassa bill.pdf',
      label: 'Thalassa bill.pdf',
    });
  });

  it('is recognised by its name when the browser gives no type', async () => {
    const bill = await prepareBill(file('bill.PDF', '', 10));
    expect(bill.contentType).toBe('application/pdf');
  });

  it('must be at most 5 MB, and not empty', async () => {
    await expect(
      prepareBill(file('big.pdf', 'application/pdf', MAX_RECEIPT_BYTES + 1)),
    ).rejects.toThrow('This PDF is over 5 MB.');
    await expect(prepareBill(file('empty.pdf', 'application/pdf', 0))).rejects.toThrow(
      'This PDF is empty.',
    );
    await expect(
      prepareBill(file('max.pdf', 'application/pdf', MAX_RECEIPT_BYTES)),
    ).resolves.toBeTruthy();
  });
});

describe('preparing a photo', () => {
  it('decodes it upright, scales it, and saves it again as a JPEG without its metadata', async () => {
    const { createImageBitmap, close, drawn } = stubBrowser(3000, 4000);
    const bill = await prepareBill(file('IMG_1234.jpg', 'image/jpeg', 3_000_000));
    expect(createImageBitmap).toHaveBeenCalledWith(expect.any(File), {
      imageOrientation: 'from-image',
    });
    expect(drawn).toEqual([[0, 0, 1200, 1600]]);
    expect(bill).toMatchObject({ contentType: 'image/jpeg', fileName: null });
    expect(bill.blob.type).toBe('image/jpeg');
    expect(bill.blob.size).toBe(200_000);
    expect(close).toHaveBeenCalled();
  });

  it('takes any image the browser can read: PNG screenshots, WebP', async () => {
    stubBrowser(1080, 2400);
    await expect(prepareBill(file('shot.png', 'image/png', 900_000))).resolves.toMatchObject({
      contentType: 'image/jpeg',
    });
  });

  it('refuses one too small to read', async () => {
    const { close } = stubBrowser(400, 300);
    await expect(prepareBill(file('tiny.jpg', 'image/jpeg', 20_000))).rejects.toThrow(
      'This photo is too small to read',
    );
    expect(close).toHaveBeenCalled();
  });

  it('refuses one still over 5 MB once saved again', async () => {
    stubBrowser(3000, 4000, MAX_RECEIPT_BYTES + 1);
    await expect(prepareBill(file('noisy.jpg', 'image/jpeg', 9_000_000))).rejects.toThrow(
      'This photo is over 5 MB.',
    );
  });

  it('says what to do when the browser can’t read it (HEIC on most browsers)', async () => {
    vi.stubGlobal('createImageBitmap', () => Promise.reject(new DOMException('no')));
    const error = await prepareBill(file('IMG_1.HEIC', '', 2_000_000)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillProblem);
    expect((error as Error).message).toContain('Share it as a JPEG');
  });

  it('falls back to a <canvas> without OffscreenCanvas', async () => {
    vi.stubGlobal('createImageBitmap', () =>
      Promise.resolve({ width: 1200, height: 1600, close: () => undefined }),
    );
    vi.stubGlobal('OffscreenCanvas', undefined);
    const toBlob = vi.fn((done: (blob: Blob | null) => void) =>
      done(new Blob([new Uint8Array(5)], { type: 'image/jpeg' })),
    );
    const realCreate = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
      tag === 'canvas'
        ? Object.assign(realCreate('canvas'), {
            getContext: () => ({ drawImage: () => undefined }),
            toBlob,
          })
        : realCreate(tag),
    );
    await expect(prepareBill(file('a.jpg', 'image/jpeg', 100))).resolves.toMatchObject({
      contentType: 'image/jpeg',
    });
    toBlob.mockImplementation((done) => done(null));
    await expect(prepareBill(file('a.jpg', 'image/jpeg', 100))).rejects.toThrow(
      'couldn’t be prepared',
    );
    spy.mockRestore();
  });
});

describe('what isn’t a bill', () => {
  it('is refused with a reason', async () => {
    await expect(prepareBill(file('notes.txt', 'text/plain', 10))).rejects.toThrow(
      'Attach a photo or a PDF.',
    );
  });
});

describe('a file’s name', () => {
  it('loses folders and control characters, and keeps its extension when shortened', () => {
    expect(cleanFileName('C:\\Users\\me\\Bill.pdf')).toBe('Bill.pdf');
    expect(cleanFileName('a/b/\u0007 Bill \u0000.pdf ')).toBe('Bill .pdf');
    expect(cleanFileName('\u0001')).toBe('bill.pdf');
    const long = `${'x'.repeat(200)}.pdf`;
    expect(cleanFileName(long)).toHaveLength(120);
    expect(cleanFileName(long).endsWith('.pdf')).toBe(true);
    expect(cleanFileName('y'.repeat(130))).toHaveLength(120);
  });
});
