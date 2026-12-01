/**
 * How big a bill's photo is when the app uploads it (docs/plans/bill-upload.md). The device scales
 * the photo down and re-encodes it as a JPEG before upload, which also drops its location data.
 * Receipt scanning's evaluation (paused) prepares its photos the same way.
 */

/** Longest side of an ordinary receipt photo. */
export const RECEIPT_PHOTO_LONG_SIDE = 1600;
/** A photo whose long side is over this many times its short side is a tall (thermal) receipt. */
export const RECEIPT_PHOTO_TALL_RATIO = 2.5;
/** A tall receipt keeps up to this width instead, so its small print stays readable. */
export const RECEIPT_PHOTO_TALL_WIDTH = 1200;
/** The longest side ever uploaded, however tall the receipt. */
export const RECEIPT_PHOTO_MAX_SIDE = 4096;
/** A photo with a shorter short side can't be read reliably: the app asks for a closer one. */
export const RECEIPT_PHOTO_MIN_SIDE = 600;

/**
 * The size to upload a `width` × `height` photo at, or null when it's too small to read. Never
 * enlarges. An ordinary photo fits in 1600 pixels; a tall receipt keeps its width up to 1200
 * pixels, however long it is, within the server's 4096-pixel limit.
 */
export function receiptPhotoSize(
  width: number,
  height: number,
): { width: number; height: number } | null {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (short < RECEIPT_PHOTO_MIN_SIDE) return null;
  const scale =
    long / short > RECEIPT_PHOTO_TALL_RATIO
      ? Math.min(1, RECEIPT_PHOTO_TALL_WIDTH / short, RECEIPT_PHOTO_MAX_SIDE / long)
      : Math.min(1, RECEIPT_PHOTO_LONG_SIDE / long);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}
