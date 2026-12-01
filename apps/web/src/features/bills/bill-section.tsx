import type { TransactionReceipt } from '@fairshare/contracts';
import { Download, ExternalLink, FileText, ImageOff, Maximize2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog } from '../../components/ui/dialog';
import { api } from '../../lib/api';
import { cn } from '../../lib/utils';
import { billLabel, DELETED_BECAUSE, formatBytes } from './bill-state';

/**
 * An expense's bill on its page (docs/plans/bill-upload.md), for everyone in the group: a photo
 * opening full screen, a PDF opening in a new tab, or why it's gone.
 *
 * - `row` (phones, inside the expense card): one attachment row, a thumbnail or a PDF tile with
 *   the bill's name and size, the whole row opening it.
 * - `panel` (desktop, the right rail above History): a card with a large preview of the photo.
 */
export function BillSection({
  receipt,
  description,
  layout = 'row',
}: {
  receipt: TransactionReceipt | null;
  description: string;
  layout?: 'row' | 'panel';
}) {
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  if (!receipt) return null;
  const url = api.receiptFileUrl(receipt.id);
  const pdf = receipt.contentType === 'application/pdf';
  const panel = layout === 'panel';
  const meta = `${pdf ? 'PDF' : 'JPEG'} · ${formatBytes(receipt.byteLength)}`;

  const frame = (children: ReactNode) => (
    <section
      aria-label="Bill"
      className={cn(
        'flex flex-col',
        panel ? 'gap-3 rounded-xl border bg-card p-5 shadow-card' : 'mt-2.5 gap-1.5',
      )}
    >
      {panel ? (
        <h2 className="text-base leading-6 font-extrabold">Bill</h2>
      ) : (
        <p className="text-xs font-bold text-muted-foreground">Bill</p>
      )}
      {children}
    </section>
  );

  // Gone (deleted with the expense, when everyone settled, replaced…) or not loading: say so.
  const notice = (text: string) => (
    <p className="flex items-center gap-2.5 rounded-lg bg-muted px-3.5 py-3 text-[15px] leading-[21px] text-muted-foreground">
      <ImageOff aria-hidden className="size-[18px] shrink-0" strokeWidth={1.9} />
      {text}
    </p>
  );
  if (receipt.deletedReason) {
    return frame(notice(`This bill was ${DELETED_BECAUSE[receipt.deletedReason]}.`));
  }

  // The row's look, shared by the photo's button and the PDF's link.
  const row =
    'flex w-full items-center gap-3 rounded-lg bg-muted p-2.5 pr-3.5 text-left outline-none transition-colors hover:bg-muted/70 focus-visible:ring-3 focus-visible:ring-focus-ring focus-visible:outline-1 focus-visible:outline-primary';
  const details = (action: ReactNode) => (
    <>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[15px] leading-5 font-bold">{billLabel(receipt)}</span>
        <span className="text-[13px] leading-[18px] text-muted-foreground tabular-nums">
          {meta}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-sm font-bold text-primary">
        {action}
      </span>
    </>
  );

  if (pdf) {
    const tile = (
      <span
        aria-hidden
        className={cn(
          'flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-md border bg-card text-muted-foreground',
          panel ? 'h-[72px] w-14' : 'h-[60px] w-12',
        )}
      >
        <FileText className="size-6" strokeWidth={1.7} />
        <span className="text-[10px] font-extrabold tracking-[0.06em]">PDF</span>
      </span>
    );
    if (panel) {
      // The rail is narrow: the name gets the row, and Open PDF a button of its own below.
      return frame(
        <>
          <div className="flex items-center gap-3 rounded-lg bg-muted p-2.5 pr-3.5">
            {tile}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[15px] leading-5 font-bold break-words">
                {billLabel(receipt)}
              </span>
              <span className="text-[13px] leading-[18px] text-muted-foreground tabular-nums">
                {meta}
              </span>
            </span>
          </div>
          <Button asChild variant="secondary" className="w-full">
            <a href={url} target="_blank" rel="noopener noreferrer">
              <ExternalLink aria-hidden strokeWidth={1.9} />
              Open PDF
            </a>
          </Button>
        </>,
      );
    }
    return frame(
      <a href={url} target="_blank" rel="noopener noreferrer" className={row}>
        {tile}
        {details(
          <>
            Open PDF
            <ExternalLink aria-hidden className="size-4" strokeWidth={1.9} />
          </>,
        )}
      </a>,
    );
  }

  const viewer = (
    <Dialog
      open={open}
      size="full"
      width="xl"
      title="Bill"
      description={description}
      onClose={() => setOpen(false)}
    >
      <div className="flex flex-col gap-3">
        <div className="flex justify-center rounded-lg bg-muted p-2">
          <img
            src={url}
            alt={`Bill for ${description}`}
            className="max-h-[calc(100dvh-16rem)] w-auto max-w-full rounded-md object-contain lg:max-h-[calc(90dvh-15rem)]"
          />
        </div>
        <p className="text-center text-[13px] text-muted-foreground tabular-nums">{meta}</p>
        <div className="flex flex-wrap justify-center gap-2.5">
          <Button asChild variant="secondary">
            <a href={url} target="_blank" rel="noopener noreferrer">
              <ExternalLink aria-hidden strokeWidth={1.9} />
              Open in a new tab
            </a>
          </Button>
          <Button asChild variant="secondary">
            <a href={url} download={`Bill - ${description}.jpg`}>
              <Download aria-hidden strokeWidth={1.9} />
              Download
            </a>
          </Button>
        </div>
      </div>
    </Dialog>
  );

  if (broken) return frame(notice('The photo couldn’t be loaded. Try again later.'));

  // The image's alt text names the button: "Bill for Dinner. Open it full size."
  const image = (className: string) => (
    <img
      src={url}
      alt={`Bill for ${description}. Open it full size.`}
      onError={() => setBroken(true)}
      className={className}
    />
  );

  if (panel) {
    return frame(
      <>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="group relative block overflow-hidden rounded-lg border bg-muted outline-none focus-visible:ring-3 focus-visible:ring-focus-ring focus-visible:outline-1 focus-visible:outline-primary"
        >
          {/* A receipt is tall: show its top, where the shop and the date are. */}
          {image(
            'block max-h-[360px] min-h-40 w-full object-cover object-top transition-transform duration-200 group-hover:scale-[1.02] motion-reduce:transition-none',
          )}
          <span
            aria-hidden
            className="absolute right-2.5 bottom-2.5 inline-flex h-8 items-center gap-1.5 rounded-full bg-card/90 px-3 text-[13px] font-bold text-foreground shadow-card backdrop-blur-sm"
          >
            <Maximize2 className="size-3.5" strokeWidth={2} />
            View
          </span>
        </button>
        <p className="text-[13px] leading-[18px] text-muted-foreground tabular-nums">
          {billLabel(receipt)} · {meta}
        </p>
        {viewer}
      </>,
    );
  }

  return frame(
    <>
      <button type="button" onClick={() => setOpen(true)} className={row}>
        {image('h-[60px] w-12 shrink-0 rounded-md border bg-card object-cover object-top')}
        {details(
          <>
            View
            <Maximize2 aria-hidden className="size-4" strokeWidth={1.9} />
          </>,
        )}
      </button>
      {viewer}
    </>,
  );
}
