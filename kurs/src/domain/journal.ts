import { payrollReceiptParts } from './payrollReceipts';
import { accountMovement, canonicalBook, cashAccount, cents, debtMovement, EMPTY_BOOK, externalOperationKey, LIFE_ACCOUNT, linkedExpenseId, postings, RESERVE_ACCOUNT, reviewedSnapshotOrder, rubles, snapshotOrder, validAmount, type AccountBook, type AccountOperation, type BankBalance, type SnapshotDecision, type SnapshotOrder } from './accounts';
import { today } from './dates';
import type { CalEvent, EventMark, Expense, ReserveMove } from './types';

const BONUS = new Set(['bonusQuarter', 'bonusYear', 'vacation', 'thirteenth']);

interface JournalInput {
  accountBook?: AccountBook;
  expenses: Expense[];
  oneOff: CalEvent[];
  marks: Record<string, EventMark>;
  reserveLog: ReserveMove[];
}

type JournalEntry = AccountOperation;

export interface JournalReview {
  kind: 'possible_duplicate' | 'snapshot_order' | 'snapshot_edit' | 'unknown_funding' | 'unknown_route' | 'journal_integrity';
  operationId: string;
  accountId: string;
  date: string;
  amount: number;
  relatedId?: string;
  snapshotId?: string;
  effect?: number;
}

/** Older marks and reserve logs are read in one place. New commands write explicit book operations. */
export function financialJournal(s: JournalInput) {
  const saved = s.accountBook ?? EMPTY_BOOK;
  if (saved.journalVersion) return { book: saved, entries: saved.operations };
  const book = canonicalBook(saved, s.expenses);
  return { book, entries: legacyEntries(s, book.operations) };
}

function legacyEntries(s: JournalInput, explicit: AccountOperation[]) {
  const entries = [...explicit];
  const linked = new Set([...entries.flatMap(op => op.eventKey ? [op.eventKey] : []), ...payrollReceiptParts(entries).keys()]);
  for (const [key, mark] of Object.entries(s.marks)) {
    if (!mark.done || linked.has(key) || !(mark.amount && mark.amount > 0)) continue;
    const one = s.oneOff.find(e => e.key === key);
    const date = mark.paidDate ?? (mark.at && Number.isFinite(Date.parse(mark.at)) ? today(new Date(mark.at)) : undefined);
    if (!date) continue;
    const base = { id: `mark:${key}`, eventKey: key, amount: mark.amount, date, at: mark.at, origin: 'exchange' as const,
      legacy: 'mark' as const, status: 'confirmed' as const, fundingSource: 'unknown' as const };
    if (key.startsWith('wk:')) {
      entries.push({ ...base, type: 'transfer', accountId: RESERVE_ACCOUNT, toAccountId: LIFE_ACCOUNT, reserveIncluded: true });
    } else if (key.startsWith('pay:') || key.startsWith('fix:') || one?.kind === 'payment') {
      entries.push({ ...base, type: 'expense', accountId: mark.paidFrom === 'card' ? LIFE_ACCOUNT : RESERVE_ACCOUNT });
    } else if (!key.startsWith('work:') && (key.startsWith('inc:') || one?.kind === 'income') &&
        !BONUS.has(one?.incomeKind ?? key.split(':')[1])) {
      entries.push({ ...base, type: 'income', accountId: LIFE_ACCOUNT });
    }
  }
  for (const move of s.reserveLog) {
    if (!move.card) continue;
    entries.push({ id: `reserve:${move.id}`, legacy: 'reserve', reserveIncluded: true, type: 'transfer',
      accountId: move.card > 0 ? RESERVE_ACCOUNT : LIFE_ACCOUNT, toAccountId: move.card > 0 ? LIFE_ACCOUNT : RESERVE_ACCOUNT,
      amount: Math.abs(move.card), date: move.date, at: move.at, legacyForKeys: move.forKeys,
      cashBooked: !move.at || undefined, origin: 'exchange', status: 'confirmed', fundingSource: 'own' });
  }
  return entries;
}

/** Convert source records on migration and on writes coming from a legacy import. */
export function materializeJournal<T extends JournalInput>(state: T, refresh = false): T {
  const book = state.accountBook ?? EMPTY_BOOK;
  if (book.journalVersion && !refresh) return state;
  const normalized = canonicalBook(book, state.expenses);
  const explicit = normalized.operations.filter(op => !op.legacy);
  // Preserve a reviewed link only while the original calendar payment still matches its archived entry.
  const reviewed = new Map(book.operations.flatMap(op =>
    op.legacy === 'mark' && op.type === 'expense' && op.expenseId ? [[op.id, op] as const] : []));
  const operations = legacyEntries(state, explicit).map(op => {
    const linked = op.legacy === 'mark' ? reviewed.get(op.id) : undefined;
    return linked && linked.date === op.date && linked.accountId === op.accountId && cents(linked.amount) === cents(op.amount) &&
      state.expenses.some(expense => expense.id === linked.expenseId) ? { ...linked, at: op.at } : op;
  });
  return { ...state, accountBook: canonicalBook({ ...normalized, journalVersion: 1,
    historicalPaymentKeys: [...new Set(state.reserveLog.flatMap(move => move.forKeys ?? []))],
    operations }, state.expenses) };
}

export interface JournalAnchor extends BankBalance {
  includedExpenseIds?: string[];
  snapshotId?: string;
  debtId?: string;
  legacyRecordedAt?: string;
  decisions?: SnapshotDecision[];
  /** Historical checks retained different same-day policies for the two accounts. */
  legacyManualOnly?: boolean;
  /** RC 3.6 saved the local card checkpoint time and a roster of recorded operations. */
  legacyLocalCard?: boolean;
}

export function journalSnapshotOrder(op: JournalEntry, anchor: JournalAnchor, accountId?: string): SnapshotOrder {
  const id = linkedExpenseId(op);
  const decision = accountId ? reviewedSnapshotOrder(anchor.decisions, op, anchor.debtId ? debtMovement(op, anchor.debtId) : accountMovement(op, accountId)) : undefined;
  if (decision) return decision;
  if (op.date === anchor.date && (anchor.excludedIds?.includes(op.id) || id && anchor.excludedIds?.includes(id))) return 'after';
  if (id && anchor.includedExpenseIds?.includes(id)) return 'included';
  if (op.legacy === 'reserve' && !op.at) return 'included';
  const order = snapshotOrder(op, anchor, id);
  if (order === 'unknown' && anchor.legacyLocalCard && accountId === LIFE_ACCOUNT &&
      op.legacyExpense && op.origin === 'manual' && !op.at && anchor.at && op.createdAt) {
    const recorded = new Date(op.createdAt);
    const captured = new Date(anchor.at);
    if (+recorded > +captured && today(recorded) === anchor.date && today(captured) === anchor.date) return 'after';
  }
  if (op.legacyExpense && !anchor.kind && (anchor.at || anchor.legacyRecordedAt) && !op.at &&
      (!anchor.legacyManualOnly || op.origin === 'manual')) {
    // Explicit compatibility for pre-2.9 locally timed snapshots. New bank points never use a backdated row's creation time.
    return snapshotOrder({ ...op, at: op.createdAt }, { ...anchor, at: anchor.at ?? anchor.legacyRecordedAt }, id);
  }
  return op.legacy && order === 'unknown' ? 'included' : order;
}

export const journalEntryAfter = (op: JournalEntry, anchor: JournalAnchor, accountId?: string) =>
  journalSnapshotOrder(op, anchor, accountId) === 'after';

export function journalAccount(entries: JournalEntry[], account: string, anchor: JournalAnchor | null, asOf: string) {
  const issues: JournalReview[] = [];
  let posted = cents(anchor?.amount ?? 0);
  let authorization = 0;
  let postedKnown = anchor?.kind !== 'available';
  for (const op of entries) {
    const included = anchor?.includedIds?.includes(op.id) && !anchor.excludedIds?.includes(op.id);
    const capturedHold = anchor?.capture?.authorizationIds?.includes(op.id) ?? included;
    if (anchor && anchor.kind !== 'posted' && included && capturedHold && op.accountId === account &&
        (op.type === 'expense' || op.type === 'credit_purchase') && !op.cashBooked) {
      if (op.authorization && op.status === 'voided') {
        posted += cents(op.amount);
        continue;
      }
      if (op.authorization && op.status === 'confirmed') postedKnown = false;
      if (op.authorizationBase && op.status === 'confirmed' && op.date <= asOf) {
        const change = cents(op.authorizationBase.amount) - cents(op.amount);
        const order = reviewedSnapshotOrder(anchor.decisions, op, change) ??
          snapshotOrder(op, { ...anchor, includedIds: undefined });
        if (order === 'after') posted += change;
        if (order === 'unknown' && change) issues.push({ kind: 'snapshot_order', operationId: op.id, accountId: account,
          date: op.date, amount: op.amount, effect: rubles(change), snapshotId: anchor.snapshotId });
        continue;
      }
    }
    if (op.status !== 'confirmed' || op.date > asOf || (account === RESERVE_ACCOUNT && op.reserveIncluded)) continue;
    const effect = accountMovement(op, account);
    if (!effect) continue;
    const hold = 'authorization' in op && op.authorization;
    if (anchor?.kind === 'posted' && hold) { authorization += effect; continue; }
    const order = anchor ? journalSnapshotOrder(op, anchor, account) : op.legacy || op.legacyExpense ? 'included' : 'after';
    if (order === 'unknown') issues.push({ kind: 'snapshot_order', operationId: op.id, accountId: account,
      date: op.date, amount: op.amount, effect: rubles(effect), snapshotId: anchor?.snapshotId });
    if (order !== 'after') continue;
    if (hold) authorization += effect;
    else posted += effect;
  }
  return { expected: rubles(posted + authorization), posted: postedKnown ? rubles(posted) : null, issues };
}

const words = (value?: string) => value?.toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** A same-day amount can only suggest an issue. Require calendar/merchant evidence as well, and preserve both rows. */
export function journalReview(s: JournalInput & { fixed?: { id: string; name: string }[] }, entries: JournalEntry[], now: string): JournalReview[] {
  const names = new Map(s.fixed?.map(row => [row.id, words(row.name)]));
  const edits: JournalReview[] = (s.accountBook?.expenseReconciliation ?? []).flatMap(row => row.before.date <= now && !row.dismissedAt ? [{
    kind: 'snapshot_edit', operationId: `expense:${row.before.id}`, relatedId: row.before.id, snapshotId: row.snapshotId,
    accountId: cashAccount(row.before) ?? row.before.creditCard ?? 'credit-unclassified', date: row.before.date,
    amount: row.before.amount, effect: rubles(cents(row.before.amount) - cents(row.proposed?.amount ?? 0)),
  }] : []);
  const ids = new Set<string>();
  const externalKeys = new Set<string>();
  const expenses = new Set<string>();
  return [...edits, ...entries.flatMap(op => {
    if (op.status !== 'confirmed' || op.date > now) return [];
    const findings: JournalReview[] = [];
    const expenseId = linkedExpenseId(op);
    const externalKey = externalOperationKey(op);
    const legs = postings(op);
    if (ids.has(op.id) || externalKey && externalKeys.has(externalKey) || expenseId && expenses.has(expenseId) ||
        !validAmount(op.amount) || legs.some(leg => !Number.isSafeInteger(leg.amount)) || legs.reduce((sum, leg) => sum + leg.amount, 0) !== 0) {
      findings.push({ kind: 'journal_integrity', operationId: op.id, accountId: op.accountId, date: op.date, amount: op.amount });
    }
    ids.add(op.id);
    if (externalKey) externalKeys.add(externalKey);
    if (expenseId) expenses.add(expenseId);
    if (op.legacyExpense && op.cashBooked) findings.push({ kind: 'unknown_route', operationId: op.id,
      accountId: op.accountId, date: op.date, amount: op.amount, relatedId: linkedExpenseId(op) });
    if ('budget' in op && op.budget?.unknown) findings.push({ kind: 'unknown_funding', operationId: op.id,
      accountId: op.accountId, date: op.date, amount: op.budget.unknown });
    if (op.type !== 'expense' || op.expenseId || !op.eventKey?.startsWith('fix:')) return findings;
    const label = names.get(op.eventKey.split(':')[1]);
    for (const e of s.expenses) {
      const merchant = words(e.note);
      if (label && merchant && merchant.length >= 3 && e.date === op.date && cents(e.amount) === cents(op.amount) &&
          e.category === 'fixed' && (label === merchant || label.startsWith(merchant + ' '))) {
        findings.push({ kind: 'possible_duplicate', operationId: op.id, relatedId: e.id, accountId: op.accountId, date: op.date, amount: op.amount });
      }
    }
    return findings;
  })];
}

/** Offer grouped review only when both sides have one candidate and agree on the account. */
export function groupablePaymentMatches(issues: JournalReview[], expenses: Expense[]) {
  const possible = issues.filter(issue => issue.kind === 'possible_duplicate');
  return possible.flatMap(issue => {
    const expense = expenses.find(row => row.id === issue.relatedId);
    if (!expense || expense.bankRoutePending || cashAccount(expense) !== issue.accountId ||
        possible.filter(other => other.operationId === issue.operationId || other.relatedId === issue.relatedId).length !== 1) return [];
    return [{ ...issue, relatedId: expense.id }];
  });
}

export function queueExpenseReview(book: AccountBook, snapshotId: string, before: Expense, proposed: Expense | undefined, at: string): AccountBook {
  const same = book.expenseReconciliation?.some(row => !row.dismissedAt && row.snapshotId === snapshotId && row.before.id === before.id &&
    JSON.stringify(row.proposed) === JSON.stringify(proposed));
  return same ? book : { ...book, expenseReconciliation: [...book.expenseReconciliation ?? [], { snapshotId, before, proposed, at }] };
}
