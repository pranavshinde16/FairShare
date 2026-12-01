import type { TransactionReceipt } from '@fairshare/contracts';
import { ExternalLink, FileText, ImageOff } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog } from '../../components/ui/dialog';
import { api } from '../../lib/api';
import { billLabel, DELETED_BECAUSE, formatBytes } from './bill-state';

/**
 * An expense's bill on its page (docs/plans/bill-upload.md), for everyone in the group: a photo's
 * thumbnail opening full screen, a PDF opening in a new tab, or why it's gone.
 */
export function BillSection({
  receipt,
  description,
}: {
  receipt: TransactionReceipt | null;
  description: string;
}) {
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  if (!receipt) return null;
  const url = api.receiptFileUrl(receipt.id);
  const heading = <p className="mb-1.5 text-xs font-bold text-muted-foreground">Bill</p>;

  if (receipt.deletedReason) {
    return (
      <section aria-label="Bill" className="mt-2.5 rounded-lg bg-muted px-3.5 py-3 text-[15px]">
        {heading}
        <p className="flex items-center gap-2 text-muted-foreground">
          <ImageOff aria-hidden className="size-[18px] shrink-0" strokeWidth={1.9} />
          This bill was {DELETED_BECAUSE[receipt.deletedReason]}.
        </p>
      </section>
    );
  }

  if (receipt.contentType === 'application/pdf') {
    return (
      <section aria-label="Bill" className="mt-2.5 rounded-lg bg-muted px-3.5 py-3 text-[15px]">
        {heading}
        <div className="flex flex-wrap items-center gap-3">
          <FileText
            aria-hidden
            className="size-6 shrink-0 text-muted-foreground"
            strokeWidth={1.7}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-semibold">{billLabel(receipt)}</span>
            <span className="text-[13px] text-muted-foreground">
              PDF · {formatBytes(receipt.byteLength)}
            </span>
          </div>
          <Button asChild variant="secondary" size="sm">
            <a href={url} target="_blank" rel="noopener noreferrer">
              <ExternalLink aria-hidden strokeWidth={1.9} />
              Open PDF
            </a>
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Bill" className="mt-2.5 rounded-lg bg-muted px-3.5 py-3 text-[15px]">
      {heading}
      {broken ? (
        <p className="flex items-center gap-2 text-muted-foreground">
          <ImageOff aria-hidden className="size-[18px] shrink-0" strokeWidth={1.9} />
          The photo couldn’t be loaded. Try again later.
        </p>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="block overflow-hidden rounded-md outline-none focus-visible:ring-3 focus-visible:ring-focus-ring"
        >
          <img
            src={url}
            alt={`Bill for ${description}. Open it full size.`}
            onError={() => setBroken(true)}
            className="h-32 w-auto max-w-full object-cover"
          />
        </button>
      )}
      <Dialog
        open={open}
        size="full"
        width="xl"
        title="Bill"
        description={description}
        onClose={() => setOpen(false)}
      >
        <div className="flex flex-col items-center gap-3">
          <img
            src={url}
            alt={`Bill for ${description}`}
            className="max-h-[75vh] w-full rounded-md object-contain"
          />
          <Button asChild variant="ghost" size="sm">
            <a href={url} target="_blank" rel="noopener noreferrer">
              <ExternalLink aria-hidden strokeWidth={1.9} />
              Open in a new tab
            </a>
          </Button>
        </div>
      </Dialog>
    </section>
  );
}
