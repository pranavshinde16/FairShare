-- Bills (receipts): the API reads, adds and updates them but never deletes a row; deleting a bill
-- deletes its file from the bucket and records it here (docs/plans/bill-upload.md).
GRANT SELECT, INSERT, UPDATE ON receipts TO fairshare_app;
--> statement-breakpoint
-- The nightly invariant check reads everything.
GRANT SELECT ON receipts TO fairshare_readonly;
