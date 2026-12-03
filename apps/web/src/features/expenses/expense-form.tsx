import type { Group, Transaction, TransactionReceipt, UpdateExpense } from '@fairshare/contracts';
import { ArrowLeft, CalendarDays, ChevronDown, NotepadText } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Avatar } from '../../components/common/avatar';
import { GroupTile } from '../../components/common/tiles';
import { Button } from '../../components/ui/button';
import { DateQuickPick, shortDate } from '../../components/ui/date-quick-pick';
import { Label } from '../../components/ui/label';
import { formatAmount, formatAmountInput, formatWholeAmount, plural } from '../../lib/money';
import { readStored, writeStored } from '../../lib/storage';
import { cn } from '../../lib/utils';
import { BillField } from '../bills/bill-field';
import { useBill } from '../bills/use-bill';
import {
  canTakePart,
  draftFromExpense,
  evaluate,
  expenseBody,
  newDraft as buildNewDraft,
  toRemember,
  type ExpenseDraft,
  type Remembered,
  type StoredSplit,
} from './split-draft';
import { SplitSheet } from './split-sheet';

export type { ExpenseDraft } from './split-draft';

/** The person's local date, "YYYY-MM-DD" (occurredOn is a calendar day, not an instant). */
export function localDate(offsetDays = 0, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A stored expense as a draft: every split reopens as it was entered (Blueprint 7.3 "Edit mode"). */
export function draftFromTransaction(
  tx: Extract<Transaction, { type: 'expense' }>,
  minorUnits: number,
): ExpenseDraft {
  return draftFromExpense({ ...tx, split: tx.splitInput }, minorUnits);
}

/** A stored expense's amount, split input and shares, so an unchanged split shows them as saved. */
export function storedSplitOf(tx: Extract<Transaction, { type: 'expense' }>): StoredSplit {
  return { amount: tx.amount, split: tx.splitInput, shares: tx.shares };
}

// The last payer and equal-split participants, per group, on this device (Blueprint 7.3).
const defaultsKey = (groupId: string) => `fairshare.expense-defaults.${groupId}`;

function storedDefaults(groupId: string): Remembered {
  try {
    const value = JSON.parse(readStored('local', defaultsKey(groupId)) ?? '{}') as unknown;
    if (typeof value !== 'object' || value === null) return {};
    const { payerId, participants } = value as Record<string, unknown>;
    return {
      ...(typeof payerId === 'string' && { payerId }),
      ...(Array.isArray(participants) &&
        participants.every((p) => typeof p === 'string') && {
          participants: participants,
        }),
    };
  } catch {
    return {};
  }
}

/** After a save: remember what this expense used, keeping what it didn't change. */
export function rememberDefaults(groupId: string, draft: ExpenseDraft) {
  writeStored(
    'local',
    defaultsKey(groupId),
    JSON.stringify({ ...storedDefaults(groupId), ...toRemember(draft) }),
  );
}

/** A new expense: the remembered payer and participants for this group, today. */
export function newDraft(group: Group, meId: string): ExpenseDraft {
  return buildNewDraft(group, meId, storedDefaults(group.id), localDate());
}

/**
 * The Add/Edit expense form (Blueprint 7.3): amount → description → Save, with the split behind
 * the summary chip. Every amount shown comes from core.computeShares seeded with the expense's ID,
 * exactly as the server computes it.
 */
export function ExpenseForm({
  id,
  group,
  meId,
  minorUnits,
  symbol,
  initial,
  stored,
  submitLabel,
  busy = false,
  error = null,
  bills,
  onSubmit,
  onCancel,
}: {
  id: string;
  group: Group;
  meId: string;
  minorUnits: number;
  symbol: string;
  initial: ExpenseDraft;
  /** When editing: the saved split, shown as saved while it's unchanged. */
  stored?: StoredSplit;
  submitLabel: string;
  busy?: boolean;
  error?: string | null;
  /**
   * The bill (docs/plans/bill-upload.md). `original`: the expense's, when editing; `restoredId`: an
   * upload from a save the server refused; `canAttach`: bills are on. Left out: no bill field.
   */
  bills?: { original: TransactionReceipt | null; restoredId?: string; canAttach: boolean };
  onSubmit: (body: UpdateExpense, draft: ExpenseDraft) => void;
  /** Desktop's Cancel beside Save (phones close with the header's ✕). */
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(() => {
    // An expense being edited shows its amount as it's written everywhere else: "4,800.00".
    const plain = /^\d+(\.\d+)?$/.test(initial.amountText);
    return plain
      ? {
          ...initial,
          amountText: formatAmountInput(
            Math.round(Number(initial.amountText) * 10 ** minorUnits),
            minorUnits,
          ),
        }
      : initial;
  });
  // Anything but one payer and an equal split opens with the sheet showing, so it's never hidden.
  const [splitOpen, setSplitOpen] = useState(
    initial.payers.mode === 'multiple' || initial.split.method !== 'equal',
  );
  const [notesOpen, setNotesOpen] = useState(initial.notes !== '');
  // Phones keep the date in the bottom bar ("Today, 13 Nov") and open the quick-pick from there.
  const [dateOpen, setDateOpen] = useState(false);
  const saveRef = useRef<HTMLButtonElement>(null);
  const headerSaveRef = useRef<HTMLButtonElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const sentenceRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const closeSplit = () => {
    setSplitOpen(false);
    requestAnimationFrame(() => sentenceRef.current?.focus());
  };
  const set = (changes: Partial<ExpenseDraft>) => setDraft((d) => ({ ...d, ...changes }));

  const money = (amount: number) => formatAmount(amount, group.currency, minorUnits);
  // Fixed for the form's life (a newer version remounts it), so the memo below stays stable.
  const [saved] = useState(stored);
  const state = useMemo(
    () =>
      evaluate(draft, {
        seed: id,
        minorUnits,
        money: (amount) => formatAmount(amount, group.currency, minorUnits),
        ...(saved && { stored: saved }),
      }),
    [draft, id, minorUnits, group.currency, saved],
  );
  const bill = useBill(group.id, bills?.original ?? null, bills?.restoredId);
  // Save waits for the bill.
  const base = expenseBody(draft, state, group.currency);
  const body: UpdateExpense | null = base && bill.field ? { ...base, ...bill.field } : null;
  // In form order: the amount (evaluate puts its problem first), the description, then the split.
  const problem =
    state.amount === null
      ? state.problem
      : !draft.description.trim()
        ? 'Add a description.'
        : (state.problem ?? bill.problem);

  const active = group.members.filter(canTakePart);
  const nameOf = (userId: string) =>
    userId === meId
      ? 'you'
      : (group.members.find((m) => m.user.id === userId)?.user.name ?? 'someone');
  const future = draft.occurredOn > localDate();
  const showDate = dateOpen;

  function submit() {
    // Ctrl/⌘+Enter reaches here without the (disabled) Save button.
    if (body && !busy && navigator.onLine) onSubmit(body, draft);
  }

  const friend =
    group.kind === 'direct' ? group.members.find((m) => m.user.id !== meId)?.user : undefined;
  const shown = error ?? (draft.amountText || draft.description ? problem : null);
  // Enter in the description goes to Save: the header's on phones, the footer's on desktop.
  const focusSave = () =>
    [headerSaveRef.current, saveRef.current].find((b) => b && b.offsetParent !== null)?.focus();

  return (
    <form
      noValidate
      className="flex min-h-full flex-1 flex-col gap-[18px] lg:grid lg:grid-cols-2 lg:items-start lg:gap-x-8"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {/* Phones: Save sits at the right of the full-screen header (DESIGN_SPEC §2). */}
      <Button
        ref={headerSaveRef}
        type="submit"
        aria-label={submitLabel}
        variant="ghost"
        disabled={!body}
        loading={busy}
        className={cn(
          'absolute top-2 right-2 z-10 px-3 text-base font-extrabold lg:hidden',
          splitOpen && 'hidden',
        )}
      >
        Save
      </Button>

      {/* ---- The expense (phones: hidden while the split editor is open) */}
      <div className={cn('flex flex-col gap-[18px]', splitOpen && 'hidden lg:flex')}>
        <div className="-mx-4 -mt-4 flex flex-wrap items-center gap-2.5 border-b px-4 py-2.5 text-[15px] lg:mx-0 lg:mt-0 lg:border-0 lg:p-0">
          <span className="text-muted-foreground">
            With <b className="font-bold text-foreground">you</b> and:
          </span>
          <span className="inline-flex h-9 items-center gap-2 rounded-full border bg-card pr-3 pl-1 text-sm font-bold">
            {friend ? (
              <Avatar
                name={friend.name}
                src={friend.avatarUrl}
                seed={friend.id}
                deleted={friend.isDeleted}
                size={24}
                className="size-7"
              />
            ) : (
              <GroupTile
                emoji={group.emoji}
                name={group.name ?? ''}
                seed={group.id}
                size={32}
                className="size-7 rounded-[8px] text-sm"
              />
            )}
            {friend ? friend.name : group.name}
          </span>
        </div>

        <div className="flex flex-col">
          <label htmlFor="expense-description" className="text-xs font-bold text-muted-foreground">
            Description
          </label>
          <input
            id="expense-description"
            value={draft.description}
            maxLength={120}
            autoComplete="off"
            placeholder="e.g. Dinner"
            onChange={(event) => set({ description: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                focusSave();
              }
            }}
            className="h-[42px] w-full border-b-2 bg-transparent text-[21px] font-bold outline-none placeholder:font-semibold placeholder:text-muted-foreground/70 focus:border-primary"
          />
        </div>

        <div className="flex items-end gap-3.5">
          <span
            aria-hidden
            className="inline-flex size-14 shrink-0 items-center justify-center rounded-2xl bg-muted text-2xl font-extrabold"
          >
            {symbol}
          </span>
          <div className="flex min-w-0 flex-1 flex-col">
            <label htmlFor="expense-amount" className="text-xs font-bold text-muted-foreground">
              Amount
            </label>
            <input
              id="expense-amount"
              data-autofocus=""
              autoFocus
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              value={draft.amountText}
              onChange={(event) => set({ amountText: event.target.value.replace(/[^\d.,]/g, '') })}
              onBlur={() => {
                if (state.amount !== null) {
                  set({ amountText: formatAmountInput(state.amount, minorUnits) });
                }
              }}
              className="h-[52px] w-full border-b-2 bg-transparent text-[38px] font-extrabold tracking-[-0.03em] tabular-nums outline-none placeholder:text-muted-foreground/50 focus:border-primary"
            />
          </div>
        </div>

        <div className="flex flex-col items-center gap-1 lg:hidden">
          <button
            type="button"
            aria-expanded={splitOpen}
            aria-controls="split-panel"
            ref={sentenceRef}
            onClick={() => {
              setSplitOpen(true);
              // The sentence is hidden behind the editor now: start from its Back button.
              requestAnimationFrame(() => backRef.current?.focus());
            }}
            className="rounded-md px-1 text-center text-base leading-[44px] outline-none focus-visible:ring-3 focus-visible:ring-focus-ring"
          >
            <Sentence draft={draft} nameOf={nameOf} />
          </button>
          {/* The remembered participants, or a hand-picked few: one tap back to everyone. */}
          {draft.split.method === 'equal' &&
            draft.split.participants.length < active.length &&
            draft.split.participants.length > 0 && (
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() =>
                  set({ split: { ...draft.split, participants: active.map((m) => m.user.id) } })
                }
              >
                Split with everyone
              </Button>
            )}
        </div>

        <PeopleCard
          className="lg:hidden"
          group={group}
          meId={meId}
          draft={draft}
          state={state}
          active={active.length}
          money={money}
          currency={group.currency}
          minorUnits={minorUnits}
        />

        <fieldset
          id="expense-date"
          className={cn('flex-col gap-1.5', showDate ? 'flex' : 'hidden lg:flex')}
        >
          <legend className="mb-1.5 text-[13px] font-bold">Date</legend>
          <DateQuickPick
            value={draft.occurredOn}
            onChange={(occurredOn) => set({ occurredOn })}
            today={localDate()}
            yesterday={localDate(-1)}
          />
          {future && (
            <p className="text-[13px] leading-5 text-muted-foreground">
              That date is in the future.
            </p>
          )}
        </fieldset>

        {/* Notes: always there on desktop; on phones, opened from the bottom bar. */}
        <div className={cn('flex-col gap-1.5', notesOpen ? 'flex' : 'hidden lg:flex')}>
          <Label htmlFor="expense-notes">Notes</Label>
          <textarea
            ref={notesRef}
            id="expense-notes"
            rows={3}
            maxLength={1000}
            placeholder="Add notes"
            value={draft.notes}
            onChange={(event) => set({ notes: event.target.value })}
            className="rounded-lg border bg-card px-3.5 py-2.5 text-base outline-none placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-focus-ring sm:text-sm"
          />
        </div>

        {bills && (bills.canAttach || bills.original) && (
          <BillField bill={bill} canAttach={bills.canAttach} />
        )}
      </div>

      {/* ---- Paid by & split (phones: its own view, opened from the sentence; desktop: the right
          half, always shown) */}
      <div
        ref={splitRef}
        // Phones: the editor takes the whole screen, its own header in place of the dialog's.
        data-hide-header={splitOpen || undefined}
        className={cn(
          'flex flex-col gap-3.5 lg:rounded-xl lg:border lg:bg-muted/40 lg:p-4',
          !splitOpen && 'hidden lg:flex',
        )}
      >
        <div className="-mx-4 -mt-4 flex min-h-[60px] items-center gap-1 border-b px-2 py-1.5 lg:hidden">
          <Button
            type="button"
            variant="plain"
            size="icon"
            className="rounded-full"
            ref={backRef}
            aria-label="Back to expense"
            onClick={closeSplit}
          >
            <ArrowLeft aria-hidden className="size-5" strokeWidth={1.9} />
          </Button>
          <div className="min-w-0 flex-1 text-center">
            <p className="text-[15px] font-extrabold">Paid by &amp; split</p>
            <p className="truncate text-xs text-muted-foreground">
              {[draft.description.trim(), state.amount !== null && money(state.amount)]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            className="px-3 text-base font-extrabold"
            onClick={closeSplit}
          >
            Done
          </Button>
        </div>
        <SplitSheet
          group={group}
          meId={meId}
          draft={draft}
          state={state}
          seed={id}
          minorUnits={minorUnits}
          money={money}
          onChange={(changes) => set(changes)}
        />
      </div>

      {/* ---- The one message (form order), and desktop's Cancel / Save. Phones: `-bottom-4` because
          sticky insets count from the scroll area's padding edge (the dialog body's 16px), and the
          bar belongs on the screen's edge, with nothing scrolling past below it. */}
      <div
        className={cn(
          'sticky -bottom-4 -mx-4 -mb-4 mt-auto flex flex-col gap-2 border-t bg-card px-3 pt-2.5 pb-[max(1.5rem,env(safe-area-inset-bottom))] lg:bottom-0 lg:col-span-2 lg:mx-0 lg:mb-0 lg:flex-row lg:items-center lg:gap-3 lg:px-0 lg:pt-4 lg:pb-0',
          // Phones: nothing to show while the split editor has the screen.
          splitOpen && !shown && 'max-lg:hidden',
        )}
      >
        {shown && (
          <p
            role={error ? 'alert' : undefined}
            className={cn(
              'text-sm leading-5 lg:flex-1',
              error
                ? 'rounded-md bg-destructive-muted px-3 py-2 text-destructive'
                : 'text-muted-foreground',
            )}
          >
            {shown}
          </p>
        )}
        {/* Phones: the date and notes (m-add-expense's bottom bar), unless the split view is open. */}
        <div className={cn('flex gap-2 lg:hidden', splitOpen && 'hidden')}>
          <Button
            type="button"
            variant="soft"
            size="sm"
            className="font-semibold"
            aria-expanded={showDate}
            aria-controls="expense-date"
            onClick={() => setDateOpen((o) => !o)}
          >
            <CalendarDays aria-hidden strokeWidth={1.9} />
            <span className="sr-only">Date: </span>
            {dateLabel(draft.occurredOn)}
          </Button>
          {!notesOpen && (
            <Button
              type="button"
              variant="soft"
              size="sm"
              className="font-semibold"
              onClick={() => {
                setNotesOpen(true);
                requestAnimationFrame(() => notesRef.current?.focus());
              }}
            >
              <NotepadText aria-hidden strokeWidth={1.9} />
              Add notes
            </Button>
          )}
        </div>
        {/* Desktop: the editor is the right half; this sums it up and takes you there. */}
        <button
          type="button"
          onClick={() => splitRef.current?.querySelector<HTMLElement>('input, button')?.focus()}
          className="hidden rounded-md text-left text-sm leading-5 text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-focus-ring lg:block"
        >
          <Sentence draft={draft} nameOf={nameOf} plain />
        </button>
        <div className="hidden gap-2.5 lg:ml-auto lg:flex">
          {onCancel && (
            <Button type="button" variant="secondary" size="md" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button ref={saveRef} type="submit" size="md" disabled={!body} loading={busy}>
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}

/** "Paid by you and split equally" (DESIGN_SPEC §5 m-add-expense), the editor's way in. */
/** The bottom bar's date: "Today, 13 Nov", "Yesterday, 12 Nov" or "8 Nov 2026". */
function dateLabel(date: string): string {
  if (date === localDate()) return `Today, ${shortDate(date)}`;
  if (date === localDate(-1)) return `Yesterday, ${shortDate(date)}`;
  return shortDate(date, true);
}

function Sentence({
  draft,
  nameOf,
  plain = false,
}: {
  draft: ExpenseDraft;
  nameOf: (userId: string) => string;
  /** Desktop's footer: bold words instead of pills. */
  plain?: boolean;
}) {
  const { payers, split } = draft;
  const paidBy =
    payers.mode === 'single'
      ? nameOf(payers.userId)
      : plural(Object.keys(payers.amounts).length, 'person', 'people');
  const how = {
    equal: 'equally',
    exact: 'by exact amounts',
    percent: 'by percentages',
    shares: 'by shares',
  }[split.method];
  if (plain) {
    return (
      <>
        Paid by <b className="font-bold text-foreground">{paidBy}</b> and split{' '}
        <b className="font-bold text-foreground">{how}</b>
      </>
    );
  }
  const pill =
    'mx-0.5 inline-flex h-9 items-center gap-1 rounded-full bg-accent px-3.5 align-middle text-[15px] font-bold text-accent-foreground';
  return (
    <>
      Paid by{' '}
      <span className={pill}>
        {paidBy}
        <ChevronDown aria-hidden className="size-4" strokeWidth={1.9} />
      </span>{' '}
      and split{' '}
      <span className={pill}>
        {how}
        <ChevronDown aria-hidden className="size-4" strokeWidth={1.9} />
      </span>
    </>
  );
}

/**
 * Who's in and what each pays (m-add-expense): "4 people · ₹750.00 / person", then each person's
 * tile with their share in whole units (§3's one exception). Before an amount: "Enter an amount to
 * see each share".
 */
function PeopleCard({
  group,
  meId,
  draft,
  state,
  active,
  money,
  currency,
  minorUnits,
  className,
}: {
  className?: string;
  group: Group;
  meId: string;
  draft: ExpenseDraft;
  state: ReturnType<typeof evaluate>;
  active: number;
  money: (amount: number) => string;
  currency: string;
  minorUnits: number;
}) {
  const { split } = draft;
  const ids =
    split.method === 'equal'
      ? split.participants
      : (state.shares?.map((s) => s.userId) ?? split.participants);
  const shareOf = (userId: string) => state.shares?.find((s) => s.userId === userId)?.amount;
  const count = ids.length;
  const amounts = state.shares?.map((s) => s.amount) ?? [];
  let rate: string | null = null;
  if (state.amount === null) rate = 'Enter an amount to see each share';
  else if (split.method === 'equal' && amounts.length > 0) {
    const [low, high] = [Math.min(...amounts), Math.max(...amounts)];
    rate = `${low === high ? money(low) : `${money(low)}–${money(high)}`} / person`;
  } else if (split.method !== 'equal') {
    rate = { exact: 'by exact amounts', percent: 'by percentages', shares: 'by shares' }[
      split.method
    ];
  }
  if (count === 0) return null;
  return (
    <section
      aria-label="Each person’s share"
      className={cn('rounded-xl border bg-card p-3.5 shadow-card', className)}
    >
      <p className="mb-3 flex justify-between gap-2 text-[13px] text-muted-foreground">
        <span>
          {split.method === 'equal' && count < active
            ? `${count} of ${plural(active, 'person', 'people')}`
            : plural(count, 'person', 'people')}
        </span>
        {rate && (
          <span
            className={cn(
              'text-right',
              state.amount !== null && 'font-extrabold text-foreground tabular-nums',
            )}
          >
            {rate}
          </span>
        )}
      </p>
      <ul className="grid grid-cols-4 gap-2">
        {ids.map((userId) => {
          const user = group.members.find((m) => m.user.id === userId)?.user;
          const share = shareOf(userId);
          return (
            <li key={userId} className="flex min-w-0 flex-col items-center gap-1">
              <Avatar
                name={user?.name ?? '?'}
                src={user?.avatarUrl}
                seed={userId}
                deleted={user?.isDeleted}
              />
              <span className="max-w-full truncate text-xs font-semibold">
                {userId === meId ? 'You' : (user?.name.split(' ')[0] ?? 'Someone')}
              </span>
              <span className="text-xs font-extrabold tabular-nums">
                {share !== undefined && state.amount !== null
                  ? formatWholeAmount(share, currency, minorUnits)
                  : '—'}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
