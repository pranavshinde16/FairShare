import { FileText, ImageOff, Paperclip, RotateCw } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { api } from '../../lib/api';
import { useOnline } from '../../lib/online';
import { cn } from '../../lib/utils';
import { billLabel, DELETED_BECAUSE, formatBytes, localOf } from './bill-state';
import { BILL_ACCEPT } from './prepare';
import type { BillControl } from './use-bill';

/**
 * The expense form's "Bill" (docs/plans/bill-upload.md): attach a photo or a PDF, which uploads at
 * once; then replace or remove it. `canAttach` is false when bills are off on the server, which
 * still lets a saved bill be removed.
 */
export function BillField({ bill, canAttach }: { bill: BillControl; canAttach: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const online = useOnline();
  const { state, preparing, notice } = bill;
  const choose = () => input.current?.click();
  const attachable = canAttach && online;
  const local = localOf(state);

  let body;
  if (preparing) {
    body = (
      <Card thumb={<Thumb />} title="Preparing the photo…">
        <Progress value={null} />
      </Card>
    );
  } else if (state.kind === 'none') {
    body = (
      <Button
        type="button"
        variant="secondary"
        className="h-auto min-h-12 justify-start border-dashed py-2 text-left"
        disabled={!attachable}
        onClick={choose}
      >
        <Paperclip aria-hidden strokeWidth={1.9} />
        <span className="flex flex-col">
          Attach bill
          <span className="text-xs font-normal text-muted-foreground">
            {!canAttach
              ? 'Bills can’t be attached right now.'
              : online
                ? 'A photo or a PDF, up to 5 MB'
                : 'You’re offline.'}
          </span>
        </span>
      </Button>
    );
  } else if (state.kind === 'saved') {
    const { receipt } = state;
    body = receipt.deletedReason ? (
      <Card
        thumb={<Thumb gone />}
        title="No bill"
        detail={`This bill was ${DELETED_BECAUSE[receipt.deletedReason]}.`}
      >
        <Actions>
          <Button type="button" variant="ghost" size="sm" disabled={!attachable} onClick={choose}>
            Attach a new one
          </Button>
        </Actions>
      </Card>
    ) : (
      <Card
        thumb={
          <Thumb
            src={receipt.contentType === 'image/jpeg' ? api.receiptFileUrl(receipt.id) : null}
          />
        }
        title={billLabel(receipt)}
        detail={formatBytes(receipt.byteLength)}
      >
        <Actions>
          <Button type="button" variant="ghost" size="sm" disabled={!attachable} onClick={choose}>
            Replace
          </Button>
          <Button type="button" variant="destructive-ghost" size="sm" onClick={bill.remove}>
            Remove
          </Button>
        </Actions>
      </Card>
    );
  } else {
    const thumb = <Thumb src={state.bill.previewUrl} />;
    const { label, byteLength } = state.bill;
    if (state.kind === 'uploading') {
      const percent = Math.round(state.progress * 100);
      body = (
        <Card thumb={thumb} title={label} detail={`Uploading… ${percent}%`}>
          <Progress value={percent} />
          <Actions>
            <Button type="button" variant="plain" size="sm" onClick={bill.remove}>
              Cancel
            </Button>
          </Actions>
        </Card>
      );
    } else if (state.kind === 'failed') {
      body = (
        <Card thumb={thumb} title={label} detail={state.message} problem>
          <Actions>
            <Button type="button" variant="ghost" size="sm" disabled={!online} onClick={bill.retry}>
              <RotateCw aria-hidden strokeWidth={1.9} />
              Retry
            </Button>
            <Button type="button" variant="destructive-ghost" size="sm" onClick={bill.remove}>
              Remove
            </Button>
          </Actions>
        </Card>
      );
    } else {
      body = (
        <Card thumb={thumb} title={label} detail={`${formatBytes(byteLength)} · Uploaded`}>
          <Actions>
            <Button type="button" variant="ghost" size="sm" disabled={!attachable} onClick={choose}>
              Replace
            </Button>
            <Button type="button" variant="destructive-ghost" size="sm" onClick={bill.remove}>
              Remove
            </Button>
          </Actions>
        </Card>
      );
    }
  }

  return (
    <section aria-labelledby="expense-bill" className="flex flex-col gap-1.5">
      <h3 id="expense-bill" className="text-[13px] font-bold">
        Bill
      </h3>
      {body}
      <p role="alert" className="text-sm leading-5 text-destructive empty:hidden">
        {notice}
      </p>
      {/* Announces how an upload ends. There from the upload's start (a live region must exist
          before its news), and only then: the form has its own status for the split. */}
      {local && (
        <p role="status" className="sr-only">
          {state.kind === 'ready' ? 'Bill uploaded.' : state.kind === 'failed' ? state.message : ''}
        </p>
      )}
      <input
        ref={input}
        type="file"
        accept={BILL_ACCEPT}
        aria-label="Bill: a photo or a PDF"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          // Cleared, so picking the same file again still counts as a change.
          event.target.value = '';
          if (file) void bill.pick(file);
        }}
      />
    </section>
  );
}

function Card({
  thumb,
  title,
  detail,
  problem = false,
  children,
}: {
  thumb: React.ReactNode;
  title: string;
  detail?: string;
  problem?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-2.5">
      <div className="flex items-center gap-3">
        {thumb}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-bold">{title}</span>
          {detail && (
            <span
              className={cn(
                'text-[13px] leading-5',
                problem ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {detail}
            </span>
          )}
        </div>
      </div>
      {children}
    </div>
  );
}

const Actions = ({ children }: { children: React.ReactNode }) => (
  <div className="-mb-1 flex flex-wrap justify-end gap-1">{children}</div>
);

/** A photo's thumbnail, a PDF's icon, or a crossed-out picture for a deleted bill. */
function Thumb({ src = null, gone = false }: { src?: string | null; gone?: boolean }) {
  const [broken, setBroken] = useState(false);
  const box =
    'inline-flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground';
  if (src && !broken) {
    return (
      <span className={box}>
        <img src={src} alt="" className="size-full object-cover" onError={() => setBroken(true)} />
      </span>
    );
  }
  const Icon = gone || broken ? ImageOff : FileText;
  return (
    <span aria-hidden className={box}>
      <Icon className="size-6" strokeWidth={1.7} />
    </span>
  );
}

/** A thin bar; `null` while how far isn't known yet. */
function Progress({ value }: { value: number | null }) {
  return (
    <div
      role="progressbar"
      aria-label="Uploading the bill"
      aria-valuemin={0}
      aria-valuemax={100}
      {...(value !== null && { 'aria-valuenow': value })}
      className="h-1.5 overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn(
          'h-full rounded-full bg-primary transition-[width]',
          value === null && 'w-1/3 animate-pulse',
        )}
        style={value !== null ? { width: `${value}%` } : undefined}
      />
    </div>
  );
}
