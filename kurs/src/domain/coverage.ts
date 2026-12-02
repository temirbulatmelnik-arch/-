// Покрытие обязательных платежей: хватит ли резерва на кредиты, рассрочку, Сплит, минималки и обязательные платежи.
// Платежи по долгам гасятся только реальными деньгами (резерв и поступления), кредитка никогда не источник платежа.
// Регулировать можно только недельные деньги на жизнь: пополнение карты и мост на кредитке.
import { accountMovement, budgetExpenses, cashAccount, cents, EMPTY_BOOK, LIFE_ACCOUNT, RESERVE_ACCOUNT, rubles, weeklyExpenseCents, type AccountOperation } from './accounts';
import { activeBridge, bridgeState, bridgeWeek, type Bridge } from './bridge';
import { cashIncomeEvent, eventsBetween, incomeStatus, type CalendarInput, type IncomeStatus } from './calendar';
import { addDays, daysBetween, ddmm, lastDay, monthKey, weekStart } from './dates';
import { RESERVE_BUFFER, weeklyLimit } from './plan';
import { UNIT_2027, with2027Unit } from './payroll';
import { paymentPreparations, type HeldPayment } from './funds';
import type { JournalReview } from './journal';
import type { Ledger } from './ledger';
import type { CalEvent, Debt, EventMark, Expense } from './types';

/** запас, ниже которого день считается узким местом */
export const NARROW = 3000;
/** горизонт прогноза, не короче */
export const HORIZON_DAYS = 150;

export interface CoverageStep {
  date: string;
  title: string;
  /** с плюсом — поступление, с минусом — платёж или пополнение карты */
  delta: number;
  /** остаток резерва после события */
  balance: number;
  kind: CalEvent['kind'] | 'bridge';
  approx?: boolean;
  key?: string;
  accountId?: string;
  confidence?: CalEvent['confidence'];
  incomeStatus?: IncomeStatus;
}

export interface CoverageMonth {
  month: string;
  payments: number;
  incomes: number;
  /** на жизнь из резерва: пополнения карты */
  life: number;
  net: number;
  min: number;
  minDate: string;
  minTitle: string;
}

export interface Coverage {
  start: number;
  from: string;
  to: string;
  steps: CoverageStep[];
  /** остаток на конец каждого дня */
  byDay: Record<string, number>;
  min: CoverageStep | null;
  /** дни ниже запаса NARROW: последний платёж такого дня */
  narrow: CoverageStep[];
  months: CoverageMonth[];
  /** первая нехватка: день и сколько не хватает в самой глубокой точке после него */
  accountRisk?: AccountRisk | null;
  accountByDay?: Record<string, Record<string, number | null>>;
  paymentFunding?: PaymentFunding[];
  transferFunding?: TransferFunding[];
  reserveLowByDay?: Record<string, number>;
  bufferRisk?: { date: string; amount: number } | null;
  maxShortfall: number;
  shortage: { date: string; title: string; amount: number } | null;
}

export interface CashProjection {
  events: CalEvent[];
  prepayments: { date: string; amount: number; releaseKeys: string[]; title: string }[];
  /** The discretionary view already limits spending by these funded card funds. */
  excludeFundedWeek?: string;
}

export interface CoverageInput {
  cal: CalendarInput;
  marks: Record<string, EventMark>;
  reserve: number;
  reserveEstimate?: number;
  debts: Debt[];
  expenses: Expense[];
  bridge?: Bridge | null;
  cash?: Record<string, number | null>;
  lifeAvailable?: number | null;
  held?: HeldPayment[];
  pending?: Record<string, number>;
  unresolvedCash?: boolean;
}

const CASH_REVIEW_REQUIRED = new Set<JournalReview['kind']>([
  'possible_duplicate', 'snapshot_order', 'snapshot_edit', 'unknown_route', 'journal_integrity',
]);

/**
 * Вход прогноза — один на всё приложение: календарь (остаток дня), «Хватит ли», «самая тонкая точка» и status.coverage
 * в файле для чата. Резерв — по учёту плюс деньги резерва на карте: поступления, ждущие перевода в резерв, и переводы
 * под ещё не отмеченные платежи. Недельные деньги считаются
 * потраченными до нуля: из резерва уходит только воскресное пополнение карты (в неделю моста — fromReserve), траты с
 * кредитки моста резерв не уменьшают — они растят долг по кредитке.
 */
export function coverageInput(s: CalendarInput & { marks: Record<string, EventMark>; expenses: Expense[] }, led: Pick<Ledger, 'reserve' | 'incomeOnCard' | 'heldOnCard'> & Partial<Pick<Ledger, 'card' | 'reserveVerified' | 'cashAccounts' | 'lifeAvailable' | 'heldForPayments' | 'pendingSweepToReserve' | 'reconciliation'>>): CoverageInput {
  return { cal: s, marks: s.marks, reserve: led.reserve + led.incomeOnCard + led.heldOnCard, debts: s.debts, expenses: s.expenses, bridge: s.bridge ?? null,
    reserveEstimate: led.reserve, lifeAvailable: led.lifeAvailable, held: led.heldForPayments, pending: led.pendingSweepToReserve,
    unresolvedCash: led.reconciliation?.some(issue => CASH_REVIEW_REQUIRED.has(issue.kind)),
    cash: s.accountBook ? { [LIFE_ACCOUNT]: led.card ?? null, [RESERVE_ACCOUNT]: led.reserveVerified ? led.reserve : null,
      ...Object.fromEntries((led.cashAccounts ?? []).map(a => [a.id, a.expected])) } : undefined };
}

/** Погашение моста и рост минималок по кредитке моста — как события прогноза */
function bridgeEvents(input: CoverageInput, from: string, to: string, calendar = eventsBetween(input.cal, from, to)): { extra: CoverageStep[]; minUp: Record<string, number> } {
  const b = activeBridge(input.bridge);
  if (!b) return { extra: [], minUp: {} };
  const card = input.debts.find(d => d.id === b.card);
  const rate = card?.rate ?? 0.4;
  const weeks = [...b.weeks].sort((x, y) => x.monday.localeCompare(y.monday));
  const used = bridgeState(input.expenses, b)?.used ?? 0;
  // худший случай: весь план моста будет взят
  const planned = Math.min(b.cap, Math.max(used, weeks.reduce((s, w) => s + w.fromCredit, 0)));
  const takenBy = (d: string) => Math.min(planned, weeks.filter(w => w.monday <= d).reduce((s, w) => s + w.fromCredit, 0));
  const extra: CoverageStep[] = [];
  if (b.repayBy && b.repayBy > from && b.repayBy <= to) {
    const months = Math.max(0, daysBetween(weeks[0].monday, b.repayBy) / 30.4);
    const amount = Math.round(planned * (1 + (rate * months) / 12));
    extra.push({ date: b.repayBy, title: 'Погасить мост на кредитке', delta: -amount, balance: 0, kind: 'bridge' });
  }
  // минималка кредитки моста растёт на ~2% от взятого + проценты за месяц, пока мост не погашен
  const minUp: Record<string, number> = {};
  const until = b.repayBy ?? to;
  for (const e of calendar) {
    if (e.kind !== 'payment' || e.debtId !== b.card || e.date > until) continue;
    if (input.cal.overrides?.[e.key]?.amount != null) continue;
    const taken = takenBy(e.date);
    if (taken > 0) minUp[e.key] = Math.round(taken * (0.02 + rate / 12));
  }
  return { extra, minUp };
}

function run(input: CoverageInput, from: string, to: string, shift?: { key: string; date: string }, scenario: Scenario = 'base'): Omit<Coverage, 'narrow' | 'months' | 'shortage' | 'maxShortfall'> {
  const { marks } = input;
  // всё неотмеченное до сегодня включительно — платежи, поступления, воскресное пополнение карты — входит сегодняшним
  // днём: в учёте резерва этих денег ещё нет (не ушли и не пришли). В день платежа, пока он не отмечен, прогноз
  // не показывает деньги, которых уже нет. Отмеченное уже отражено в резерве и в прогноз не входит
  const events = eventsBetween(input.cal, addDays(from, -45), to)
    .filter(e => !marks[e.key]?.done && (e.kind !== 'income' || e.date >= from))
    .flatMap(e => {
      const result = projectedEvent(e, scenario);
      return result && result.date <= to ? [result] : [];
    });
  const due = events.filter(e => e.date <= from);
  const ahead = events.filter(e => e.date > from);
  const { extra, minUp } = bridgeEvents(input, from, to);
  const step = (e: CalEvent, date: string): CoverageStep => ({
    date: shift && e.key === shift.key ? shift.date : date, title: e.title, kind: e.kind, approx: e.approx, key: e.key, balance: 0,
    incomeStatus: incomeStatus(e),
    delta: e.kind === 'income' ? e.amount : -(e.amount + (minUp[e.key] ?? 0)),
  });
  const list: CoverageStep[] = [...due.map(e => step(e, from)), ...ahead.map(e => step(e, e.date)), ...extra]
    .sort((a, b) => a.date.localeCompare(b.date) || b.delta - a.delta);
  let balance = cents(input.reserve);
  const byDay: Record<string, number> = {};
  for (const s of list) { balance += cents(s.delta); s.balance = rubles(balance); byDay[s.date] = s.balance; }
  const min = list.reduce<CoverageStep | null>((m, s) => (!m || s.balance < m.balance ? s : m), null);
  return { start: input.reserve, from, to, steps: list, byDay, min };
}

export type Scenario = 'base' | 'cautious' | 'stress';
export interface AccountRisk {
  date: string;
  title: string;
  accountId?: string;
  amount: number | null;
  reason: 'unassigned' | 'unverified' | 'insufficient';
}

export interface PaymentFunding {
  key: string;
  date: string;
  title: string;
  accountId?: string;
  amount: number;
  available: number | null;
  shortfall: number | null;
  prepareBy: string;
  held?: number;
  fromReserve?: number | null;
  inTransit?: number;
  reserveShortfall?: number;
}

export interface TransferFunding {
  id: string;
  date: string;
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  available: number | null;
  status: 'projected' | 'insufficient' | 'unverified';
}

const REGULAR = new Set(['salary', 'advance', 'bonusMonthly']);
function includeIncome(e: CalEvent, scenario: Scenario): boolean {
  if (!cashIncomeEvent(e) || e.payroll?.documented || e.payroll?.bankConfirmed) return false;
  if (e.payroll?.vacationId) return true;
  if (incomeStatus(e) === 'conditional') return scenario === 'base';
  if (e.confidence === 'confirmed' || e.confidence === 'regular' || (e.incomeKind && REGULAR.has(e.incomeKind))) return true;
  if (e.confidence === 'estimate') return scenario === 'base';
  return scenario === 'base' && !e.approx && e.dateMode === 'exact' && e.confidence !== 'tentative';
}

export function projectedEvent(e: CalEvent, scenario: Scenario): CalEvent | null {
  if (e.projection === 'conditional' || e.projection === 'internal_transfer' ||
      (e.projection === 'review' && e.kind !== 'income' && scenario === 'base')) return null;
  if (e.kind !== 'income') return scenario !== 'base' && e.possibleExtra
    ? { ...e, amount: rubles(cents(e.amount) + cents(e.possibleExtra)) } : e;
  if (!includeIncome(e, scenario)) return null;
  if (e.payroll?.vacationId && e.confidence === 'tentative' && scenario !== 'base') {
    return { ...e, amount: rubles(Math.round(cents(e.amount) * (scenario === 'cautious' ? 0.8 : 0.7))),
      date: scenario === 'stress' ? addDays(e.date, 14) : e.date };
  }
  return e;
}

interface Deduction { accountId: string; amount: number }
type Projection = ReturnType<typeof run>;

type FundedWeek = Extract<AccountOperation, { type: 'transfer' }> & { eventKey: string };

function fundedWeeks(book: CalendarInput['accountBook'], asOf: string) {
  const firstWeek = `wk:${weekStart(asOf)}`;
  return (book?.operations ?? []).filter((op): op is FundedWeek =>
    op.type === 'transfer' && op.purpose === 'weekly' && op.status === 'confirmed' && op.date <= asOf &&
    op.accountId === RESERVE_ACCOUNT && op.toAccountId === LIFE_ACCOUNT &&
    !!op.eventKey?.startsWith('wk:') && op.eventKey >= firstWeek);
}

function runAccounts(input: CoverageInput, from: string, to: string, scenario: Scenario, deduction?: Deduction, projection?: CashProjection): Projection {
  const balances = new Map(Object.entries(input.cash ?? {}).map(([id, amount]) => [id, amount === null ? null : cents(amount)]));
  let total = [...balances.values()].reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const balanceOn = (id?: string) => id ? balances.get(id) ?? null : null;
  // An existing book value still contributes to aggregate estimated liquidity. It cannot
  // authorize a transfer or prepayment without a bank snapshot for the reserve.
  if (balanceOn(RESERVE_ACCOUNT) == null && input.reserveEstimate != null) total += cents(input.reserveEstimate);
  const start = rubles(total);
  let weeklyCash = input.lifeAvailable == null ? input.lifeAvailable : cents(input.lifeAvailable);
  const preparing = input.held !== undefined;
  const earmarks = [...(input.held ?? [])];
  const daily: NonNullable<Coverage['accountByDay']> = {};
  const reserveLowByDay: Record<string, number> = {};
  let dayLow: number | null = null;
  const steps: CoverageStep[] = [];
  const paymentFunding: PaymentFunding[] = [];
  const transferFunding: TransferFunding[] = [];
  const byDay: Record<string, number> = {};
  let accountRisk: AccountRisk | null = null;
  let bufferRisk: Coverage['bufferRisk'] = null;
  const move = (id: string | undefined, delta: number) => {
    const value = balanceOn(id);
    if (id && value != null) {
      balances.set(id, value + delta);
      if (id === RESERVE_ACCOUNT) dayLow = Math.min(dayLow ?? value, value + delta);
    }
  };
  const projectTransfer = (op: Extract<AccountOperation, { type: 'transfer' }>) => {
    const posted = { ...op, status: 'confirmed' as const };
    move(op.accountId, accountMovement(posted, op.accountId));
    move(op.toAccountId, accountMovement(posted, op.toAccountId));
  };
  const projectCash = (accountId: string | undefined, date: string, delta: number) => {
    if (!accountId || !delta) return;
    const operation: AccountOperation = { id: 'projection', type: delta > 0 ? 'income' : 'expense',
      amount: rubles(Math.abs(delta)), date, accountId, origin: 'manual', status: 'confirmed', fundingSource: 'unknown' };
    move(accountId, accountMovement(operation, accountId));
  };
  const requireMoney = (id: string | undefined, amount: number, date: string, title: string, available = balanceOn(id)) => {
    if (!accountRisk && (available == null || available < amount)) {
      accountRisk = { accountId: id, date, title, amount: available == null ? null : rubles(amount - available),
        reason: !id ? 'unassigned' : available == null ? 'unverified' : 'insufficient' };
    }
    return available;
  };
  const push = (step: Omit<CoverageStep, 'balance' | 'delta'>, delta: number) => {
    total += delta;
    steps.push({ ...step, delta: rubles(delta), balance: rubles(total) });
    if (total < cents(RESERVE_BUFFER) && !bufferRisk) bufferRisk = { date: step.date, amount: rubles(cents(RESERVE_BUFFER) - total) };
  };
  if (total < cents(RESERVE_BUFFER)) bufferRisk = { date: from, amount: rubles(cents(RESERVE_BUFFER) - total) };
  if (deduction) {
    const amount = cents(deduction.amount);
    requireMoney(deduction.accountId, amount, from, 'Досрочное погашение');
    projectCash(deduction.accountId, from, -amount);
    push({ date: from, title: 'Досрочное погашение', kind: 'payment', accountId: deduction.accountId }, -amount);
  }
  const book = input.cal.accountBook;
  const singleCard = book?.paymentRouting === 'life';
  const weeklyFunding = new Map(fundedWeeks(book, from).map(op => [op.eventKey, op]));
  const weeklySpent = new Map<string, number>();
  if (weeklyFunding.size) for (const expense of budgetExpenses(input.expenses, book ?? EMPTY_BOOK)) {
    if (cashAccount(expense) !== LIFE_ACCOUNT || expense.date > from) continue;
    const monday = weekStart(expense.date);
    weeklySpent.set(monday, (weeklySpent.get(monday) ?? 0) + weeklyExpenseCents(expense));
  }

  const byDate = new Map<string, CalEvent[]>();
  const { extra, minUp } = bridgeEvents(input, from, to, projection?.events);
  for (const event of projection?.events ?? eventsBetween(input.cal, addDays(from, -45), to)) {
    const funded = event.kind === 'weekly' && weeklyFunding.has(event.key);
    if (!funded && (input.marks[event.key]?.done || (event.kind !== 'payment' && event.date < from))) continue;
    const e = projection ? event : projectedEvent(event, scenario);
    if (!e || e.date > to) continue;
    const date = e.date < from ? from : e.date;
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date)!.push(e);
  }
  const stress = scenario === 'stress' ? book?.stress : undefined;
  const forecastSweep = (id: string, date: string, amount: number) => {
    if (!singleCard || amount <= 0) return;
    const available = balanceOn(LIFE_ACCOUNT);
    const known = available != null && balanceOn(RESERVE_ACCOUNT) != null;
    const status = !known ? 'unverified' : available < amount ? 'insufficient' : 'projected';
    transferFunding.push({ id: `sweep:${id}`, date, fromAccountId: LIFE_ACCOUNT, toAccountId: RESERVE_ACCOUNT, amount: rubles(amount),
      available: available == null ? null : rubles(available), status });
    if (status === 'projected') {
      projectTransfer({ id, date, amount: rubles(amount), type: 'transfer', accountId: LIFE_ACCOUNT,
        toAccountId: RESERVE_ACCOUNT, purpose: 'sweep', fundingSource: 'own', origin: 'manual', status: 'planned' });
    }
  };
  const transfers = (book?.operations ?? []).filter(op => op.type === 'transfer' && op.status === 'planned' && !(singleCard && op.purpose) && op.date >= from && op.date <= to);
  for (let date = from; date <= to; date = addDays(date, 1)) {
    dayLow = balanceOn(RESERVE_ACCOUNT);
    const day = byDate.get(date) ?? [];
    const repayments = extra.filter(x => x.date === date);
    for (const step of repayments) {
      if (projection?.prepayments.some(action => action.date < date && action.releaseKeys.includes('bridge:' + input.bridge?.card))) continue;
      const accountId = singleCard ? LIFE_ACCOUNT : book?.paymentAccounts['bridge-repayment'];
      const fundedFrom = singleCard ? RESERVE_ACCOUNT : accountId;
      requireMoney(fundedFrom, cents(-step.delta), date, step.title);
      projectCash(fundedFrom, date, cents(step.delta));
      push({ date, title: step.title, kind: 'bridge', accountId }, cents(step.delta));
    }
    if (stress?.date === date) {
      requireMoney(stress.accountId, cents(stress.amount), date, 'Непредвиденный необходимый расход');
      projectCash(stress.accountId, date, -cents(stress.amount));
      push({ date, title: 'Непредвиденный необходимый расход', kind: 'payment', accountId: stress.accountId }, -cents(stress.amount));
    }
    // Утренний автоплатёж должен быть обеспечен до зачислений и плановых переводов этого же дня.
    for (const e of day.filter(x => x.kind !== 'income')) {
      if (e.kind === 'weekly') {
        const nextMonday = e.key.startsWith('wk:') ? e.key.slice(3) : weekStart(addDays(date, 1));
        // Сумма отдельного пополнения может быть лишь частью расходов недели.
        const target = cents(bridgeWeek(input.bridge ?? input.cal.bridge, nextMonday)?.fromReserve ??
          weeklyLimit(input.debts, nextMonday, input.cal.weeklyOverrides));
        const funded = weeklyFunding.get(e.key);
        if (funded) {
          // Перевод уже учтён в остатках. Незачисленная часть плана ещё требует денег из резерва.
          const transferred = cents(funded.amount);
          const assigned = transferred - cents(funded.weeklyExcess ?? 0);
          const spent = weeklySpent.get(nextMonday) ?? 0;
          const fundedRemainder = Math.max(0, assigned - spent);
          // Старое пополнение доводило карту до цели с учётом остатка. Без размеченного переноса
          // меньшая сумма такого перевода не доказывает, что нужно ещё раз списать разницу из резерва.
          const reserveRemainder = funded.weeklyCarry == null ? 0 : Math.max(0, target - assigned - Math.max(0, spent - assigned));
          const cardRemainder = projection?.excludeFundedWeek === e.key ? 0 : fundedRemainder;
          if (!cardRemainder && !reserveRemainder) continue;
          const title = 'Необходимые расходы недели';
          if (cardRemainder) {
            const physical = balanceOn(LIFE_ACCOUNT);
            const available = physical == null || weeklyCash == null ? null : Math.max(0, Math.min(physical, weeklyCash));
            requireMoney(LIFE_ACCOUNT, cardRemainder, date, title, available);
            const allocated = Math.min(cardRemainder, available ?? 0);
            projectCash(LIFE_ACCOUNT, date, -allocated);
            if (weeklyCash != null) weeklyCash -= allocated;
          }
          if (reserveRemainder) {
            requireMoney(RESERVE_ACCOUNT, reserveRemainder, date, title);
            projectCash(RESERVE_ACCOUNT, date, -reserveRemainder);
          }
          const accountId = cardRemainder && reserveRemainder ? undefined : cardRemainder ? LIFE_ACCOUNT : RESERVE_ACCOUNT;
          push({ date, title, kind: 'weekly', key: e.key, accountId }, -(cardRemainder + reserveRemainder));
          continue;
        }
        const existing = singleCard ? 0 : Math.min(target, Math.max(0, weeklyCash === undefined ? balanceOn(LIFE_ACCOUNT) ?? 0 : weeklyCash ?? 0));
        if (weeklyCash != null) weeklyCash -= existing;
        const topUp = target - existing;
        if (topUp > 0) requireMoney(RESERVE_ACCOUNT, topUp, date, e.title);
        projectCash(RESERVE_ACCOUNT, date, -topUp);
        projectCash(LIFE_ACCOUNT, date, -existing);
        push({ date, title: 'Необходимые расходы недели', kind: 'weekly', key: e.key, accountId: RESERVE_ACCOUNT }, -target);
        continue;
      }
      const amount = cents(e.amount + (projection ? 0 : minUp[e.key] ?? 0));
      if (amount <= 0) continue;
      const group = preparing ? paymentPreparations([{ ...e, projection: undefined, amount: rubles(amount) }], {}, earmarks,
        rubles(balanceOn(RESERVE_ACCOUNT) ?? 0))[0] : undefined;
      const physical = balanceOn(e.accountId);
      const prepared = group && e.accountId !== RESERVE_ACCOUNT && physical != null
        ? Math.min(Math.max(0, physical), cents(group.prepared)) : physical;
      const available = group && e.accountId !== RESERVE_ACCOUNT ? prepared : requireMoney(e.accountId, amount, date, e.title);
      const routeUnverified = physical == null;
      const urgentShortfall = date <= from && available != null && available < amount;
      const reserveShortfall = group?.reserveShortfall ?? 0;
      if (group && !accountRisk && (routeUnverified || urgentShortfall || reserveShortfall > 0)) {
        accountRisk = { accountId: e.accountId, date, title: e.title,
          amount: routeUnverified ? null : reserveShortfall > 0 ? reserveShortfall : rubles(amount - (available ?? 0)),
          reason: !e.accountId ? 'unassigned' : routeUnverified ? 'unverified' : 'insufficient' };
      }
      if (group?.accountId && (group.toFund || group.inTransit)) {
        if (group.toFund) transferFunding.push({ id: `prepare:${e.key}`, date: group.remindDate,
          fromAccountId: RESERVE_ACCOUNT, toAccountId: group.accountId, amount: group.toFund,
          available: balanceOn(RESERVE_ACCOUNT) == null ? null : rubles(balanceOn(RESERVE_ACCOUNT)!),
          status: routeUnverified || balanceOn(RESERVE_ACCOUNT) == null ? 'unverified' : reserveShortfall > 0 ? 'insufficient' : 'projected' });
        if (group.inTransit) transferFunding.push({ id: `forward:${e.key}`, date: group.remindDate,
          fromAccountId: LIFE_ACCOUNT, toAccountId: group.accountId, amount: group.inTransit,
          available: rubles(Math.min(cents(group.inTransit), Math.max(0, balanceOn(LIFE_ACCOUNT) ?? 0))),
          status: routeUnverified ? 'unverified' : 'projected' });
      }
      const unverifiedFunding = !e.accountId || physical == null || (preparing && e.accountId !== RESERVE_ACCOUNT && balanceOn(RESERVE_ACCOUNT) == null);
      paymentFunding.push({ key: e.key, date, title: e.title, accountId: e.accountId, amount: rubles(amount),
        available: unverifiedFunding || available == null ? null : rubles(available),
        shortfall: unverifiedFunding || available == null ? null : rubles(Math.max(0, amount - available)), prepareBy: group?.remindDate ?? addDays(e.date, -1),
        ...(group ? { held: group.prepared, fromReserve: unverifiedFunding ? null : group.toFund, inTransit: group.inTransit, reserveShortfall: unverifiedFunding ? undefined : group.reserveShortfall } : {}) });
      if (group?.accountId && group.accountId !== RESERVE_ACCOUNT) {
        projectCash(group.accountId, date, -(available ?? 0));
        projectCash(LIFE_ACCOUNT, date, -cents(group.inTransit));
        projectCash(RESERVE_ACCOUNT, date, -cents(group.toFund ?? 0));
      } else projectCash(e.accountId, date, -amount);
      push({ date, title: e.title, kind: e.kind, key: e.key, accountId: e.accountId, approx: e.approx, confidence: e.confidence }, -amount);
    }
    for (const op of transfers.filter(op => op.date === date)) {
      if (op.type !== 'transfer') continue;
      const available = requireMoney(op.accountId, cents(op.amount), date, 'Перевод между счетами');
      const status = available == null ? 'unverified' : available < cents(op.amount) ? 'insufficient' : 'projected';
      transferFunding.push({ id: op.id, date, fromAccountId: op.accountId, toAccountId: op.toAccountId, amount: op.amount,
        available: available == null ? null : rubles(available), status });
      if (status !== 'projected') continue;
      projectTransfer(op);
    }
    if (date === from) forecastSweep('pending', date, cents(input.pending?.[LIFE_ACCOUNT] ?? 0));
    for (const e of day.filter(x => x.kind === 'income')) {
      const accountId = e.accountId ?? LIFE_ACCOUNT;
      projectCash(accountId, date, cents(e.amount));
      push({ date, title: e.title, kind: 'income', key: e.key, accountId, approx: e.approx, confidence: e.confidence,
        incomeStatus: incomeStatus(e) }, cents(e.amount));
      if (accountId === LIFE_ACCOUNT) forecastSweep(e.key, date, cents(e.amount));
    }
    for (const action of projection?.prepayments.filter(action => action.date === date) ?? []) {
      for (const key of action.releaseKeys) {
        const index = earmarks.findIndex(row => row.key === key && row.accountId === LIFE_ACCOUNT);
        if (index < 0) continue;
        const [row] = earmarks.splice(index, 1);
        const amount = cents(row.amount);
        move(LIFE_ACCOUNT, -amount);
        move(RESERVE_ACCOUNT, amount);
      }
      requireMoney(RESERVE_ACCOUNT, cents(action.amount), date, action.title);
      move(RESERVE_ACCOUNT, -cents(action.amount));
      push({ date, title: action.title, kind: 'payment', accountId: RESERVE_ACCOUNT }, -cents(action.amount));
    }
    if (dayLow != null) reserveLowByDay[date] = rubles(dayLow);
    byDay[date] = rubles(total);
    daily[date] = Object.fromEntries([...balances].map(([id, value]) => [id, value === null ? null : rubles(value)]));
  }
  const min = steps.reduce<CoverageStep | null>((m, s) => (!m || s.balance < m.balance ? s : m), null);
  return { start, from, to, steps, byDay, accountByDay: daily, accountRisk, paymentFunding, transferFunding, bufferRisk, min, reserveLowByDay };
}

/** Сравнение двух расчётных единиц с одинаковыми остатками, счетами и обязательствами. */
export function compare2027Coverage(input: CoverageInput, from: string, scenario: Scenario = 'cautious') {
  const work = input.cal.work;
  if (!work || from > '2027-12-31') return [];
  return UNIT_2027.map(unit => {
    const model = { ...input, cal: { ...input.cal, work: { ...with2027Unit(work, unit.unit), cautiousUnit2027: undefined } } };
    const result = coverage(model, from, scenario, '2027-12-31');
    return { ...unit, ...result };
  });
}

export function scenarioInput(input: CoverageInput, scenario: Scenario): CoverageInput {
  const work = input.cal.work;
  return scenario !== 'base' && work?.cautiousUnit2027
    ? { ...input, cal: { ...input.cal, work: with2027Unit(work, work.cautiousUnit2027) } } : input;
}

export function safePrepayment(input: CoverageInput, from: string, accountId: string): number {
  if (input.unresolvedCash) return 0;
  if (input.held !== undefined && accountId === LIFE_ACCOUNT) return 0;
  const bank = input.cash?.[accountId];
  const available = input.held !== undefined && accountId !== RESERVE_ACCOUNT
    ? Math.max(0, (bank ?? 0) - (accountId === LIFE_ACCOUNT ? input.lifeAvailable ?? 0 : 0) -
      (input.pending?.[accountId] ?? 0) - (input.held ?? []).filter(row => row.accountId === accountId).reduce((sum, row) => sum + row.amount, 0))
    : bank;
  if (available == null || available <= 0) return 0;
  const baseline = coverage(input, from, 'cautious');
  if (baseline.accountRisk || baseline.shortage || baseline.bufferRisk) return 0;
  const cautious = scenarioInput(input, 'cautious');
  let low = 0;
  let high = cents(Math.min(available, Math.max(0, Math.min(baseline.min?.balance ?? baseline.start, baseline.start) - RESERVE_BUFFER)));
  while (low < high) {
    const attempt = Math.ceil((low + high) / 2);
    const result = runAccounts(cautious, from, baseline.to, 'cautious', { accountId, amount: rubles(attempt) });
    if (result.accountRisk || result.bufferRisk) high = attempt - 1;
    else low = attempt;
  }
  return rubles(low);
}

export function prepaymentReadiness(input: CoverageInput, from: string, accountId: string) {
  if (input.unresolvedCash) return { amount: null, reason: 'Сначала сверить операции, влияющие на остатки' };
  if (input.cash?.[accountId] == null) return { amount: null, reason: 'Уточнить банковский остаток' };
  return { amount: safePrepayment(input, from, accountId), reason: null };
}

/** Прогноз резерва от сегодня: не меньше 150 дней и до первой крупной премии после самого тонкого места */
export function coverage(input: CoverageInput, from: string, scenario: Scenario = 'base', until?: string, projection?: CashProjection): Coverage {
  const model = scenarioInput(input, scenario);
  let to = until && until >= from ? until : addDays(from, HORIZON_DAYS);
  const runModel = (end: string) => model.cash ? runAccounts(model, from, end, scenario, undefined, projection) : run(model, from, end, undefined, scenario);
  let base = runModel(to);
  if (!until) {
    const big = eventsBetween(model.cal, base.min?.date ?? from, addDays(from, 400))
      .find(e => e.kind === 'income' && e.amount >= 100_000 && !model.marks[e.key]?.done && projectedEvent(e, scenario));
    if (big && big.date > to) { to = big.date; base = runModel(to); }
  }
  const { steps, min } = base;

  // узкие места: по дню — последний платёж, после которого остаток ниже запаса
  const narrowDays = new Map<string, CoverageStep>();
  for (const s of steps) if (s.delta < 0 && s.balance < NARROW) narrowDays.set(s.date, s);
  const narrow = [...narrowDays.values()];

  const months = new Map<string, CoverageMonth>();
  for (const s of steps) {
    const m = monthKey(s.date);
    const r = months.get(m) ?? { month: m, payments: 0, incomes: 0, life: 0, net: 0, min: Infinity, minDate: s.date, minTitle: s.title };
    const delta = cents(s.delta);
    if (delta > 0) r.incomes += delta;
    else if (s.kind === 'weekly') r.life -= delta;
    else r.payments -= delta;
    r.net += delta;
    if (s.balance < r.min) { r.min = s.balance; r.minDate = s.date; r.minTitle = s.title; }
    months.set(m, r);
  }

  const firstNeg = base.start < 0 ? { balance: base.start, date: from, title: 'Остатки на начало прогноза' } : steps.find(s => s.balance < 0);
  const shortage = firstNeg ? { date: firstNeg.date, title: firstNeg.title, amount: -firstNeg.balance } : null;
  const monthly = [...months.values()].map(({ incomes, payments, life, net, ...period }) => ({
    ...period, incomes: rubles(incomes), payments: rubles(payments), life: rubles(life), net: rubles(net),
  }));
  return { ...base, narrow, months: monthly, shortage, maxShortfall: Math.max(0, -Math.min(base.start, min?.balance ?? base.start)), to, min };
}

/** Сколько можно забрать из свободных денег до первой надёжной выплаты. Платежи в её день идут раньше зачисления. */
export function positionBeforeIncome(input: CoverageInput, from: string) {
  const horizon = addDays(from, 45);
  const model = scenarioInput(input, 'cautious');
  const candidates = eventsBetween(model.cal, addDays(from, -45), horizon);
  const income = candidates.find(e => e.kind === 'income' && e.date >= from && !model.marks[e.key]?.done &&
    !e.payroll?.documented && !e.payroll?.bankConfirmed && incomeStatus(e) !== 'conditional' &&
    (e.confidence === 'confirmed' || e.confidence === 'regular' || e.incomeKind && REGULAR.has(e.incomeKind))) ?? null;
  const until = income?.date ?? horizon;
  if (!input.cash || input.cash[LIFE_ACCOUNT] == null || input.cash[RESERVE_ACCOUNT] == null) {
    return { income, until, available: null, shortage: null, accountRisk: null, limitingStep: null };
  }
  const weekKey = `wk:${weekStart(from)}`;
  const events = candidates.flatMap(event => {
    if (event.kind === 'income') return [];
    // Без даты выплаты число будущих недель условно. Они остаются в общем прогнозе,
    // а дневное ограничение сохраняет текущую неделю и обязательства на всём горизонте.
    if (!income && event.kind === 'weekly' && event.key.startsWith('wk:') && event.key > weekKey) return [];
    const projected = projectedEvent(event, 'cautious');
    return projected && projected.date <= until ? [projected] : [];
  });
  const cov = coverage(model, from, 'cautious', until, { events, prepayments: [], excludeFundedWeek: weekKey });
  const available = cov.shortage || cov.accountRisk?.reason === 'insufficient'
    ? 0 : rubles(Math.max(0, Math.min(cents(cov.start), cents(cov.min?.balance ?? cov.start))));
  return { income, until, available, shortage: cov.shortage, accountRisk: cov.accountRisk, limitingStep: cov.min };
}

export function discretionaryLiquidityCap(input: CoverageInput, from: string): number | null {
  return positionBeforeIncome(input, from).available;
}

export const COVERAGE_SCENARIOS = ['base', 'cautious', 'stress'] as const;
export const SCENARIO_ASSUMPTIONS: Record<Scenario, string> = {
  base: 'Условные доходы включены. Отпускные — по плановой оценке. Спорная доплата к обязательству не включена.',
  cautious: 'Без условных доходов. Плановые отпускные — 80%. По спорным доплатам проверяется верхняя граница.',
  stress: 'Без условных доходов. Плановые отпускные — 70% с задержкой на 14 дней. Учтены верхние границы платежей и заданный внеплановый расход.',
};

export function compareCoverage(input: CoverageInput, from: string, to: string) {
  if (to < from) return [];
  const scenarios = COVERAGE_SCENARIOS.map(scenario => ({ scenario, cov: coverage(input, from, scenario, to) }));
  const cautious = scenarios[1].cov;
  const comparisonDate = cautious.min && cautious.min.balance < cautious.start ? cautious.min.date : from;
  const baseline = new Map(scenarios[0].cov.steps.filter(step => step.key).map(step => [step.key!, step]));
  return scenarios.map(({ scenario, cov }) => {
    const min = Math.min(cov.start, cov.min?.balance ?? cov.start);
    const flows = { forecastIncome: 0, conditionalIncome: 0, expenses: 0 };
    for (const step of cov.steps) {
      if (step.date > comparisonDate) break;
      const group = step.kind !== 'income' ? 'expenses' : step.incomeStatus === 'conditional' ? 'conditionalIncome' : 'forecastIncome';
      flows[group] += cents(step.delta);
    }
    const stepsByKey = new Map(cov.steps.filter(step => step.key).map(step => [step.key!, step]));
    const changedFlows = scenario === 'base'
      ? cov.steps.filter(step => step.incomeStatus === 'conditional').map(step => ({ key: step.key, title: step.title, date: step.date, amount: step.delta }))
      : [...new Set([...baseline.keys(), ...stepsByKey.keys()])].flatMap(key => {
        const a = baseline.get(key), b = stepsByKey.get(key);
        if (a?.delta === b?.delta && a?.date === b?.date) return [];
        return [{ key, title: (a ?? b)!.title, date: b?.date ?? a?.date, amount: b?.delta ?? 0, baseDate: a?.date, baseAmount: a?.delta ?? 0 }];
      });
    const criticalDates = cov.narrow.filter(step => step.balance < 0).slice(0, 5)
      .map(({ date, title, balance }) => ({ date, title, balance }));
    return { scenario, from, to, min, minDate: cov.min && cov.min.balance < cov.start ? cov.min.date : from,
      firstShortage: cov.shortage, maxShortfall: cov.maxShortfall, accountRisk: cov.accountRisk, bufferRisk: cov.bufferRisk,
      assumptions: SCENARIO_ASSUMPTIONS[scenario], criticalDates, changedFlows,
      comparisonDate, closingOnComparisonDate: rubles(cents(cov.start) + flows.forecastIncome + flows.conditionalIncome + flows.expenses),
      flowsOnComparisonDate: { forecastIncome: rubles(flows.forecastIncome), conditionalIncome: rubles(flows.conditionalIncome), expenses: rubles(-flows.expenses) } };
  });
}

export interface CoverageHint {
  text: string;
  /** закрывает ли нехватку сама по себе */
  closes: boolean;
}

/** Что можно сделать с нехваткой — только недельными деньгами; кредитка для платежа по долгу не предлагается */
export function coverageHints(input: CoverageInput, from: string, cov: Coverage): CoverageHint[] {
  if (input.cash) {
    const risk = cov.accountRisk;
    if (!risk) return cov.shortage ? [{ text: 'Уточните даты поступлений и пересмотрите необязательные расходы до первой нехватки.', closes: false }] : [];
    return [{ text: risk.reason === 'unassigned' ? 'Укажите карту списания в платеже.'
      : risk.reason === 'unverified' ? 'Сверьте остаток на счёте списания.'
      : 'Подготовьте деньги на счёте списания заранее и проверьте, хватит ли их на остальных счетах.', closes: false }];
  }
  const s = cov.shortage;
  if (!s) return [];
  const hints: CoverageHint[] = [];
  // перенести последнее пополнение карты до нехватки на день ближайшего поступления после него
  const top = [...cov.steps].reverse().find(x => x.kind === 'weekly' && x.date <= s.date && x.key);
  if (top) {
    const income = cov.steps.find(x => x.delta > 0 && x.date > top.date);
    if (income) {
      const moved = run(input, from, cov.to, { key: top.key!, date: income.date });
      const ok = !moved.steps.some(x => x.balance < 0);
      hints.push({ text: `Перенести пополнение карты ${ddmm(top.date)} на ${ddmm(income.date)} (${income.title})${ok ? ' — нехватка закрывается' : ' — не хватает всё равно'}`, closes: ok });
    }
  }
  const oneOff = cov.steps.filter(x => x.kind === 'payment' && x.date <= s.date && x.key && !x.key.startsWith('pay:') && !x.key.startsWith('fix:'));
  for (const o of oneOff) hints.push({ text: `Если «${o.title}» ещё не оплачено — сдвинуть или уменьшить`, closes: -o.delta >= s.amount });
  if (!hints.some(h => h.closes)) hints.push({ text: 'Подсказки нехватку не закрывают — нужен пересчёт плана, отправьте файл в Claude', closes: false });
  return hints;
}

/**
 * Резерв к вечеру каждого дня [from..to] по прогнозу: в день с событиями — остаток после них, без событий — как
 * накануне. До начала прогноза (прошедшие дни) и после его конца — null: остаток дня в календаре — это ровно прогноз
 * покрытия, другого расчёта нет.
 */
export function reserveByDay(cov: Coverage, from: string, to: string): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  let v = cov.start;
  for (let d = cov.from; d < from && d <= cov.to; d = addDays(d, 1)) if (cov.byDay[d] != null) v = cov.byDay[d];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (d < cov.from || d > cov.to) { out[d] = null; continue; }
    if (cov.byDay[d] != null) v = cov.byDay[d];
    out[d] = v;
  }
  return out;
}

/** День календаря */
export interface DayMoney {
  date: string;
  /** неоплаченное: что уходит (платежи, пополнение карты) и что приходит */
  out: number;
  in: number;
  /** сумма неоплаченных событий дня со знаком — её и показывает ячейка */
  sum: number;
  /** события дня есть, и все отмечены (оплачены, пришли, долито) */
  paid: boolean;
  documented?: boolean;
  /** всего отмечено в этот день — для зачёркнутой подписи, на суммы не влияет */
  paidTotal: number;
  /** резерв к вечеру по прогнозу покрытия; null — день прошёл или за горизонтом прогноза */
  total: number | null;
  past: boolean;
  /** шаги прогноза без события в календаре (погашение моста) */
  extra: { title: string; delta: number }[];
}

/**
 * Дни месяца для календаря. Остаток — из прогноза покрытия (reserveByDay); в сумму дня входят только неоплаченные
 * события: оплаченное уже ушло из резерва в день оплаты, на будущих днях оно не считается ни в сумме, ни в остатке.
 */
export function monthDays(events: CalEvent[], marks: Record<string, EventMark>, cov: Coverage, month: string, now: string): DayMoney[] {
  const from = `${month}-01`, to = `${month}-${String(lastDay(month)).padStart(2, '0')}`;
  const level = reserveByDay(cov, from, to);
  return Array.from({ length: lastDay(month) }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, '0')}`;
    const list = events.filter(e => e.date === date);
    const open = list.filter(e => !marks[e.key]?.done && projectedEvent(e, 'base'));
    const done = list.filter(e => marks[e.key]?.done || e.payroll?.bankConfirmed);
    const documented = list.some(e => e.payroll?.documented && !marks[e.key]?.done && !e.payroll.bankConfirmed);
    const extra = cov.steps.filter(x => x.kind === 'bridge' && x.date === date).map(x => ({ title: x.title, delta: x.delta }));
    const out = open.filter(e => e.kind !== 'income').reduce((t, e) => t + cents(e.amount), 0) - extra.reduce((t, x) => t + Math.min(0, cents(x.delta)), 0);
    const inc = open.filter(e => e.kind === 'income').reduce((t, e) => t + cents(e.amount), 0);
    return {
      date, out: rubles(out), in: rubles(inc), sum: rubles(inc - out),
      paid: done.length > 0 && open.length === 0 && !documented,
      ...(documented ? { documented } : {}),
      paidTotal: rubles(done.filter(e => e.kind !== 'income' || cashIncomeEvent(e)).reduce((t, e) => t + cents(marks[e.key]?.amount ?? e.amount), 0)),
      total: level[date],
      past: date < now,
      extra,
    };
  });
}
