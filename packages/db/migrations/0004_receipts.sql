CREATE TABLE "receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"group_id" uuid NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"content_type" text NOT NULL,
	"byte_length" integer NOT NULL,
	"file_name" text,
	"storage_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attached_at" timestamp with time zone,
	"delete_requested_at" timestamp with time zone,
	"deleted_reason" text,
	"file_deleted_at" timestamp with time zone,
	CONSTRAINT "receipts_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "receipts_content_type" CHECK ("receipts"."content_type" IN ('image/jpeg', 'application/pdf')),
	CONSTRAINT "receipts_byte_length" CHECK ("receipts"."byte_length" BETWEEN 1 AND 5242880),
	CONSTRAINT "receipts_file_name" CHECK (length("receipts"."file_name") BETWEEN 1 AND 120),
	CONSTRAINT "receipts_deleted_reason" CHECK ("receipts"."deleted_reason" IN ('expense_deleted', 'group_settled', 'replaced', 'removed', 'discarded', 'abandoned')),
	CONSTRAINT "receipts_delete_requested" CHECK (("receipts"."delete_requested_at" IS NULL) = ("receipts"."deleted_reason" IS NULL)),
	CONSTRAINT "receipts_file_deleted" CHECK ("receipts"."file_deleted_at" IS NULL OR "receipts"."delete_requested_at" IS NOT NULL),
	CONSTRAINT "receipts_storage_key" CHECK (("receipts"."storage_key" IS NULL) = ("receipts"."file_deleted_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "receipt_id" uuid;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipts_uploader_created_idx" ON "receipts" USING btree ("uploaded_by","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "receipts_pending_delete_idx" ON "receipts" USING btree ("delete_requested_at") WHERE "receipts"."delete_requested_at" IS NOT NULL AND "receipts"."file_deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "receipts_unattached_idx" ON "receipts" USING btree ("created_at") WHERE "receipts"."attached_at" IS NULL AND "receipts"."delete_requested_at" IS NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_receipt_id_unique" UNIQUE("receipt_id");--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_receipt_expense" CHECK ("transactions"."receipt_id" IS NULL OR "transactions"."type" = 'expense');