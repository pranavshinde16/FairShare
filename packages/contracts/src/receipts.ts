import { z } from 'zod';
import { Timestamp, Uuid } from './primitives';

// Bills attached to expenses (docs/plans/bill-upload.md): a photo or a PDF, uploaded straight to the
// bucket, then attached when the expense is saved. Everyone in the group can see it.

/** The largest bill, photo or PDF: 5 MB. The database's CHECK uses the same number. */
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

/** A photo (re-encoded as JPEG on the device, which drops its location) or a PDF as it is. */
export const ReceiptContentType = z.enum(['image/jpeg', 'application/pdf']);
export type ReceiptContentType = z.infer<typeof ReceiptContentType>;

/** Why a bill's file was deleted. */
export const ReceiptDeletedReason = z.enum([
  'expense_deleted',
  'group_settled',
  'replaced',
  'removed',
  'discarded',
  'abandoned',
]);
export type ReceiptDeletedReason = z.infer<typeof ReceiptDeletedReason>;

/** A PDF's name as shown with it. Path separators and control characters are refused. */
export const ReceiptFileName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^/\\\p{Cc}]+$/u, 'must be a plain file name');

/**
 * POST /groups/:groupId/receipts: start uploading a bill. The ID is made on the device, so a retry
 * is a replay. The size is checked against the stored file before the bill is attached.
 */
export const CreateReceiptRequest = z
  .strictObject({
    id: Uuid,
    contentType: ReceiptContentType,
    byteLength: z.int().min(1).max(MAX_RECEIPT_BYTES),
    /** A PDF's name; photos have none. */
    fileName: ReceiptFileName.optional(),
  })
  .refine((r) => r.contentType === 'application/pdf' || r.fileName === undefined, {
    message: 'only a PDF has a file name',
    path: ['fileName'],
  });
export type CreateReceiptRequest = z.infer<typeof CreateReceiptRequest>;

/** The presigned PUT: send the file to `url` with exactly these headers before `expiresAt`. */
export const ReceiptUpload = z.object({
  url: z.url(),
  headers: z.record(z.string(), z.string()),
  expiresAt: Timestamp,
});
export type ReceiptUpload = z.infer<typeof ReceiptUpload>;

/**
 * A bill as an expense shows it. `deletedReason` is set once its file was deleted (the expense was
 * deleted, the group settled up…); the expense keeps the summary so the page can say why.
 */
export const TransactionReceipt = z.object({
  id: Uuid,
  contentType: ReceiptContentType,
  byteLength: z.int().min(1),
  fileName: z.string().nullable(),
  deletedReason: ReceiptDeletedReason.nullable(),
});
export type TransactionReceipt = z.infer<typeof TransactionReceipt>;

/**
 * The answer to POST /groups/:groupId/receipts: the bill, and where to upload it. A replay after the
 * bill was attached or discarded has no upload, so its file can't be replaced.
 */
export const CreateReceiptResponse = z.object({
  receipt: TransactionReceipt,
  upload: ReceiptUpload.nullable(),
});
export type CreateReceiptResponse = z.infer<typeof CreateReceiptResponse>;

/** GET /features: what this server has turned on, so the app can hide what it can't use. */
export const Features = z.object({ receipts: z.boolean(), typedAi: z.boolean() });
export type Features = z.infer<typeof Features>;
