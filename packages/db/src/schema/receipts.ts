import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, timestamptz } from './columns';
import { groups } from './groups';
import { users } from './users';

/** What a bill may be: a photo (a JPEG made on the device) or a PDF. */
export const RECEIPT_CONTENT_TYPES = ['image/jpeg', 'application/pdf'] as const;

/** Why a bill's file was deleted. */
export const RECEIPT_DELETED_REASONS = [
  'expense_deleted', // its expense was deleted
  'group_settled', // a payment left every balance in the group at zero
  'replaced', // another bill took its place on the expense
  'removed', // taken off the expense
  'discarded', // its uploader dropped it before attaching it
  'abandoned', // never attached within 24 hours
] as const;

/** 5 MB: contracts' MAX_RECEIPT_BYTES (a test keeps them equal). */
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

/**
 * An expense's bill: a photo or PDF in object storage under `storage_key`, attached to at most one
 * expense (transactions.receipt_id). Rows are never deleted. A bill's file is deleted in two steps
 * (docs/plans/bill-upload.md): the row is marked (`delete_requested_at`, `deleted_reason`) in the
 * transaction that decides it, and from then on the file is never served; once the file is gone
 * from the bucket, `storage_key` is null and `file_deleted_at` records when.
 */
export const receipts = pgTable(
  'receipts',
  {
    /** Made on the device (UUIDv7), so starting an upload is idempotent. */
    id: uuid('id').primaryKey(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => groups.id),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => users.id),
    contentType: text('content_type', { enum: RECEIPT_CONTENT_TYPES }).notNull(),
    /** What the device declared; the stored file is checked against it before it's attached. */
    byteLength: integer('byte_length').notNull(),
    /** A PDF's name, shown with it. Null for photos. */
    fileName: text('file_name'),
    /** The file's object key while it exists: incoming/<id> until attached, then kept/<id>. */
    storageKey: text('storage_key').unique(),
    createdAt: createdAt(),
    /** When the file was checked and the bill attached to an expense. */
    attachedAt: timestamptz('attached_at'),
    deleteRequestedAt: timestamptz('delete_requested_at'),
    deletedReason: text('deleted_reason', { enum: RECEIPT_DELETED_REASONS }),
    fileDeletedAt: timestamptz('file_deleted_at'),
  },
  (t) => [
    check('receipts_content_type', sql`${t.contentType} IN ('image/jpeg', 'application/pdf')`),
    check(
      'receipts_byte_length',
      sql`${t.byteLength} BETWEEN 1 AND ${sql.raw(String(MAX_RECEIPT_BYTES))}`,
    ),
    check('receipts_file_name', sql`length(${t.fileName}) BETWEEN 1 AND 120`),
    check(
      'receipts_deleted_reason',
      sql`${t.deletedReason} IN ('expense_deleted', 'group_settled', 'replaced', 'removed', 'discarded', 'abandoned')`,
    ),
    // A reason exactly when deleting was decided, and the file goes only after that.
    check(
      'receipts_delete_requested',
      sql`(${t.deleteRequestedAt} IS NULL) = (${t.deletedReason} IS NULL)`,
    ),
    check(
      'receipts_file_deleted',
      sql`${t.fileDeletedAt} IS NULL OR ${t.deleteRequestedAt} IS NOT NULL`,
    ),
    // The file is either still there, or its deletion is recorded.
    check(
      'receipts_storage_key',
      sql`(${t.storageKey} IS NULL) = (${t.fileDeletedAt} IS NOT NULL)`,
    ),
    // The per-person limit counts recent uploads.
    index('receipts_uploader_created_idx').on(t.uploadedBy, t.createdAt.desc().nullsFirst()),
    // The sweep: deletions decided but not done, and uploads that might be abandoned.
    index('receipts_pending_delete_idx')
      .on(t.deleteRequestedAt)
      .where(sql`${t.deleteRequestedAt} IS NOT NULL AND ${t.fileDeletedAt} IS NULL`),
    index('receipts_unattached_idx')
      .on(t.createdAt)
      .where(sql`${t.attachedAt} IS NULL AND ${t.deleteRequestedAt} IS NULL`),
  ],
);
