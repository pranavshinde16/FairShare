// Making a bill ready to upload (docs/plans/bill-upload.md). A photo is decoded with its
// orientation, scaled with core's size rule and encoded as a JPEG on a canvas: smaller, and without
// its location or any other metadata. A PDF goes as it is.

import { MAX_RECEIPT_BYTES, type ReceiptContentType } from '@fairshare/contracts';
import { receiptPhotoSize } from '@fairshare/core';

export type PreparedBill = {
  blob: Blob;
  contentType: ReceiptContentType;
  /** A PDF's name, cleaned; photos have none. */
  fileName: string | null;
  /** What the person sees on screen for it. */
  label: string;
};

/** A file that can't be a bill, with what to tell the person. */
export class BillProblem extends Error {
  override readonly name = 'BillProblem';
}

/** What the file picker offers: photos (and the camera on phones) and PDFs. */
export const BILL_ACCEPT = 'image/*,application/pdf';

const JPEG_QUALITY = 0.85;

/** A name safe to send and show: no folders or control characters, at most 120 characters. */
export function cleanFileName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!clean) return 'bill.pdf';
  if (clean.length <= 120) return clean;
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : '';
  return clean.slice(0, 120 - ext.length) + ext;
}

const isPdf = (file: File) =>
  file.type === 'application/pdf' || (!file.type && /\.pdf$/i.test(file.name));

/** The bill to upload for a picked file, or a BillProblem saying why it can't be one. */
export async function prepareBill(file: File): Promise<PreparedBill> {
  if (isPdf(file)) {
    if (file.size > MAX_RECEIPT_BYTES) throw new BillProblem('This PDF is over 5 MB.');
    if (file.size === 0) throw new BillProblem('This PDF is empty.');
    const fileName = cleanFileName(file.name);
    return { blob: file, contentType: 'application/pdf', fileName, label: fileName };
  }
  if (!file.type.startsWith('image/') && !/\.(heic|heif)$/i.test(file.name)) {
    throw new BillProblem('Attach a photo or a PDF.');
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new BillProblem(
      'This photo can’t be read here. Share it as a JPEG, or attach a screenshot of it.',
    );
  }
  try {
    const size = receiptPhotoSize(bitmap.width, bitmap.height);
    if (!size) throw new BillProblem('This photo is too small to read. Take it a little closer.');
    const blob = await encodeJpeg(bitmap, size);
    if (blob.size > MAX_RECEIPT_BYTES) throw new BillProblem('This photo is over 5 MB.');
    return { blob, contentType: 'image/jpeg', fileName: null, label: 'Photo of the bill' };
  } finally {
    bitmap.close();
  }
}

async function encodeJpeg(
  bitmap: ImageBitmap,
  { width, height }: { width: number; height: number },
): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d')!;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    return canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, width, height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) =>
        blob ? resolve(blob) : reject(new BillProblem('This photo couldn’t be prepared.')),
      'image/jpeg',
      JPEG_QUALITY,
    ),
  );
}
