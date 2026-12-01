import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RECEIPT_PHOTO_LONG_SIDE,
  RECEIPT_PHOTO_MAX_SIDE,
  RECEIPT_PHOTO_MIN_SIDE,
  RECEIPT_PHOTO_TALL_WIDTH,
  receiptPhotoSize,
} from './photo';

describe('receiptPhotoSize', () => {
  it('fits an ordinary photo in 1600 pixels, either way up', () => {
    expect(receiptPhotoSize(4080, 3060)).toEqual({ width: 1600, height: 1200 });
    expect(receiptPhotoSize(3060, 4080)).toEqual({ width: 1200, height: 1600 });
  });

  it('never enlarges', () => {
    expect(receiptPhotoSize(980, 1568)).toEqual({ width: 980, height: 1568 });
    expect(receiptPhotoSize(1600, 1600)).toEqual({ width: 1600, height: 1600 });
  });

  it('keeps a tall receipt 1200 pixels wide, however long, within 4096', () => {
    expect(receiptPhotoSize(1500, 4000)).toEqual({ width: 1200, height: 3200 });
    expect(receiptPhotoSize(900, 3000)).toEqual({ width: 900, height: 3000 });
    expect(receiptPhotoSize(1500, 6000)).toEqual({ width: 1024, height: 4096 });
    // Exactly 2.5 is still an ordinary photo.
    expect(receiptPhotoSize(1000, 2500)).toEqual({ width: 640, height: 1600 });
  });

  it('refuses a photo too small to read', () => {
    expect(receiptPhotoSize(599, 2000)).toBeNull();
    expect(receiptPhotoSize(800, 500)).toBeNull();
    expect(receiptPhotoSize(600, 600)).toEqual({ width: 600, height: 600 });
  });

  it('keeps the shape, stays within the limits and never enlarges', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: RECEIPT_PHOTO_MIN_SIDE, max: 12_000 }),
        fc.integer({ min: RECEIPT_PHOTO_MIN_SIDE, max: 12_000 }),
        (width, height) => {
          const size = receiptPhotoSize(width, height)!;
          expect(size.width).toBeLessThanOrEqual(width);
          expect(size.height).toBeLessThanOrEqual(height);
          expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(RECEIPT_PHOTO_MAX_SIDE);
          const tall = Math.max(width, height) / Math.min(width, height) > 2.5;
          const limit = tall ? RECEIPT_PHOTO_TALL_WIDTH : RECEIPT_PHOTO_LONG_SIDE;
          const side = tall ? Math.min(size.width, size.height) : Math.max(size.width, size.height);
          expect(side).toBeLessThanOrEqual(limit);
          // The shape survives rounding: the short side is within a pixel of where it should be.
          const [longSide, shortSide] = width >= height ? ['width', 'height'] : ['height', 'width'];
          const expected =
            (size[longSide as 'width'] * Math.min(width, height)) / Math.max(width, height);
          expect(Math.abs(size[shortSide as 'width'] - expected)).toBeLessThanOrEqual(1);
        },
      ),
    );
  });
});
