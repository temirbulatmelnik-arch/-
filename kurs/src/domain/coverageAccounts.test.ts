import { describe, expect, it } from 'vitest';
import { EMPTY_BOOK, type AccountOperation } from './accounts';
import { coverage, coverageInput, COVERAGE_SCENARIOS, positionBeforeIncome, safePrepayment, type CoverageInput } from './coverage';
import type { CalEvent, Expense } from './types';
import { availableToday, dayBudget } from './summary';
import { addDays } from './dates';

const date = '2026-11-23';
const payment: CalEvent = { key: 'bill', title: 'Автоплатёж', kind: 'payment', date: '2026-11-24', dateMode: 'exact', amount: 8000, accountId: 'debit' };
const salary: CalEvent = { key: 'salary', title: 'Оплата труда', kind: 'income', incomeKind: 'salary', date: payment.date,
  dateMode: 'exact', amount: 10000, confidence: 'regular', accountId: 'debit' };
const bonus: CalEvent = { ...salary, key: 'year', incomeKind: 'bonusYear', date: '2026-12-01', amount: 120000, confidence: 'estimate' };
function input(events: CalEvent[], cash: CoverageInput['cash']): CoverageInput {
  return { marks: {}, reserve: 0, debts: [], expenses: [], cash, cal: { debts: [], incomes: [], fixed: [],
    templateFrom: date.slice(0, 7), weeklyOverrides: [], oneOff: events, accountBook: EMPTY_BOOK } };
}

describe('платёжеспособность по счетам', () => {
  it('разрешает дневной бюджет уже обеспеченной недели без будущих доходов', () => {
    const now = '2026-11-25';
    const state = input([], { life: 10_000, reserve: 50_000 });
    state.reserve = 50_000;
    state.lifeAvailable = 10_000;
    state.cal.accountBook = { ...EMPTY_BOOK, paymentRouting: 'life', paymentAccounts: { [payment.key]: 'reserve' } };
    state.cal.weeklyOverrides = Array.from({ length: 7 }, (_, index) => {
      const monday = addDays(date, index * 7);
      return { from: monday, to: addDays(monday, 6), amount: 10_000 };
    });
    const daily = () => availableToday(dayBudget(state.expenses, state.debts, state.cal.weeklyOverrides, now),
      state.lifeAvailable!, positionBeforeIncome(state, now).available);
    expect(daily()).toBe(2_000);
    state.expenses = [{ id: 'shop', date: now, amount: 504.45, source: 'life', category: 'groceries', createdAt: '' }];
    state.cash!.life = state.lifeAvailable = 9_495.55;
    expect(daily()).toBe(1_495.55);
    expect(coverage(state, now).shortage).not.toBeNull();

    state.cal.oneOff = [{ ...payment, date: '2026-12-08', title: 'Погашение', amount: 65_000, accountId: 'reserve' }];
    expect(positionBeforeIncome(state, now)).toMatchObject({ available: 0,
      shortage: { date: '2026-12-08', title: 'Погашение', amount: 5_504.45 } });
    expect(daily()).toBe(0);

    state.cal.oneOff[0].amount = 55_000;
    expect(positionBeforeIncome(state, now)).toMatchObject({ available: 0, shortage: null,
      accountRisk: { date: '2026-12-08', title: 'Погашение', amount: 5_000, reason: 'insufficient' } });
  });
  it('показывает кассовый риск на карте при достаточной сумме всех счетов и зарплате в тот же день', () => {
    const cov = coverage(input([payment, salary], { debit: 2000, reserve: 380000, life: 1000 }), date, 'cautious');
    expect(cov.shortage).toBeNull();
    expect(cov.accountRisk).toMatchObject({ date: payment.date, accountId: 'debit', amount: 6000 });
    expect(cov.accountByDay?.[payment.date].debit).toBe(4000);
    expect(cov.to >= '2027-04-22').toBe(true);
  });

  it('повторно прогоняет все дни после досрочки; реальный лимит ограничен конкретным счётом', () => {
    expect(safePrepayment(input([payment, salary], { debit: 9000, reserve: 380000, life: 1000 }), date, 'debit')).toBe(1000);
    expect(safePrepayment(input([payment, salary], { debit: 2000, reserve: 380000, life: 1000 }), date, 'debit')).toBe(0);
    expect(safePrepayment(input([{ ...payment, accountId: undefined }], { debit: 60000, reserve: 380000, life: 1000 }), date, 'debit')).toBe(0);
  });

  it('учитывает ежемесячную премию в осторожном режиме, годовую только в базовом, стресс как расход', () => {
    const regular = { ...salary, incomeKind: 'bonusMonthly' as const };
    const state = input([regular, bonus], { debit: 0, reserve: 380000, life: 0 });
    state.cal.accountBook = { ...EMPTY_BOOK, stress: { date, amount: 1800, accountId: 'reserve' } };
    expect(coverage(state, date).steps.map(s => s.key)).toContain(bonus.key);
    const cautious = coverage(state, date, 'cautious');
    expect(cautious.steps.map(s => s.key)).not.toContain(bonus.key);
    expect(cautious.steps.map(s => s.key)).toContain(regular.key);
    expect(coverage(state, date, 'stress').byDay[date]).toBe(cautious.byDay[date] - 1800);
  });
});

it('строит два независимых кассовых прогноза на весь 2027 год с одной и той же истории', async () => {
  const { compare2027Coverage } = await import('./coverage');
  const s = input([], { life: 200000, reserve: 350000, debit: 0 });
  s.cal.work = { from: '2026-10-01', rates: [{ from: '2026-10-01', unit: 2071, positionUnits: 23, rankUnits: 6,
    seniority: 0.25, conditions: 0.45, monthlyBonus: 0.45, confidence: 'estimate' }] };
  const ranges = compare2027Coverage(s, date);
  expect(ranges).toMatchObject([{ id: 'law', unit: 2157 }, { id: 'proposal', unit: 2167 }]);
  expect(ranges.every(r => r.to >= '2027-12-31')).toBe(true);
  const advance2026 = 'inc:advance:2026-12';
  const advance2027 = 'inc:advance:2027-01';
  expect(ranges[0].steps.find(e => e.key === advance2026)?.delta).toBe(ranges[1].steps.find(e => e.key === advance2026)?.delta);
  expect(ranges[1].steps.find(e => e.key === advance2027)!.delta).toBeGreaterThan(ranges[0].steps.find(e => e.key === advance2027)!.delta);
  expect(s.cal.work.rates).toMatchObject([{ from: '2026-10-01', unit: 2071 }]);
});

it('checks each obligation and funds the following morning only from a feasible planned transfer', () => {
  const state = input([payment, { ...payment, key: 'unassigned', accountId: undefined }], { debit: 2500, reserve: 100000, life: 5000 });
  state.cal.accountBook = { ...EMPTY_BOOK, operations: [{
    id: 'move-for-bill', date, type: 'transfer', accountId: 'reserve', toAccountId: 'debit',
    amount: 5500, origin: 'manual', status: 'planned', fundingSource: 'own',
  }] };
  const actual = coverage(state, date);
  expect(actual.paymentFunding?.find(row => row.key === 'bill')).toMatchObject({
    available: 8000, shortfall: 0, prepareBy: date,
  });
  expect(actual.paymentFunding?.find(row => row.key === 'unassigned')).toMatchObject({ available: null, shortfall: null });
  expect(actual.transferFunding).toMatchObject([{ status: 'projected' }]);
  state.cash!.reserve = 5400;
  const rejected = coverage(state, date);
  expect(rejected.transferFunding).toMatchObject([{ status: 'insufficient' }]);
  expect(rejected.paymentFunding?.find(row => row.key === 'bill')).toMatchObject({ available: 2500, shortfall: 5500 });
  state.cash!.reserve = 100000;
  state.cal.accountBook.operations[0].date = payment.date;
  expect(coverage(state, date).paymentFunding?.find(row => row.key === 'bill')?.shortfall).toBe(5500);
});

it('compares scenarios on identical exact dates, separating conditional receipts from ordinary estimates', async () => {
  const { compareCoverage } = await import('./coverage');
  const until = '2026-12-02';
  const seasonal = { ...bonus, date: '2026-11-30', key: 'conditional', amount: 1800 };
  const later = { ...bonus, date: '2026-12-23', key: 'outside' };
  const state = input([payment, salary, seasonal, later], { debit: 5000, reserve: 8000, life: 5000 });
  const rows = compareCoverage(state, date, until);
  expect(rows).toHaveLength(3);
  expect(rows.every(row => row.to === until && row.comparisonDate === rows[0].comparisonDate)).toBe(true);
  expect(coverage(state, date, 'base', until).steps.some(step => step.key === 'outside')).toBe(false);
  expect(rows[1].flowsOnComparisonDate.conditionalIncome).toBe(0);
  expect(rows[0].closingOnComparisonDate).toBeGreaterThanOrEqual(rows[1].closingOnComparisonDate);
});

it('budgets an unconfirmed supplement under one payment key, without an extra disbursement', async () => {
  const { eventsBetween } = await import('./calendar');
  const regular = { ...payment, key: 'pay:sample:2026-11', debtId: 'sample' };
  const review = { ...payment, key: 'review:sample', amount: 1200, accountId: undefined };
  const state = input([regular, review], { debit: 8800, reserve: 350000, life: 1000 });
  state.cal.overrides = { [review.key]: { projection: 'review', reviewFor: regular.key } };
  expect(eventsBetween(state.cal, payment.date, payment.date).filter(e => e.kind === 'payment'))
    .toMatchObject([{ key: regular.key, amount: 8000, possibleExtra: 1200 }]);
  const run = (scenario: 'base' | 'cautious' | 'stress') => coverage(state, date, scenario, payment.date);
  expect(run('base').paymentFunding).toMatchObject([{ accountId: 'debit', amount: 8000, shortfall: 0 }]);
  expect(run('cautious').paymentFunding).toMatchObject([{ accountId: 'debit', amount: 9200, shortfall: 400 }]);
  expect(run('stress').paymentFunding).toMatchObject([{ accountId: 'debit', amount: 9200, shortfall: 400 }]);
  state.marks[regular.key] = { done: true, at: payment.date + 'T06:00:00Z', paidDate: payment.date, amount: 9200 };
  state.cal.marks = state.marks;
  expect(run('cautious').paymentFunding).toEqual([]);
});

describe('недельное финансирование в прогнозе', () => {
  const sunday = '2026-12-06';
  const monday = '2026-12-07';
  const transfer: AccountOperation = {
    id: 'week-funding', eventKey: `wk:${monday}`, type: 'transfer', purpose: 'weekly',
    date: sunday, accountId: 'reserve', toAccountId: 'life', origin: 'manual',
    amount: 9000, status: 'confirmed', fundingSource: 'own', weeklyCarry: 1000,
  };

  function funds(confirmed: boolean, cash = confirmed ? { reserve: 1000, life: 10000 } : { reserve: 10000, life: 1000 }) {
    const state = input([], cash);
    state.lifeAvailable = cash.life;
    state.cal.weeklyOverrides = [{ from: monday, to: '2026-12-13', amount: 9000 }];
    state.cal.accountBook = { ...EMPTY_BOOK, paymentRouting: 'life', operations: confirmed ? [transfer] : [] };
    if (confirmed) state.marks[transfer.eventKey!] = { done: true, amount: transfer.amount, at: `${sunday}T17:00:00Z`, paidDate: sunday };
    return state;
  }

  it.each(COVERAGE_SCENARIOS)('сохраняет покрытие после фактического внутреннего перевода (%s)', scenario => {
    const pending = coverage(funds(false), sunday, scenario, sunday);
    const booked = coverage(funds(true), sunday, scenario, sunday);
    expect(pending.start).toBe(11000);
    expect(booked.start).toBe(11000);
    expect(booked.accountRisk).toBeNull();
    expect(pending.accountByDay?.[sunday]).toEqual({ reserve: 1000, life: 1000 });
    expect(booked.accountByDay?.[sunday]).toEqual({ reserve: 1000, life: 1000 });
    expect(booked.byDay[sunday]).toBe(2000);
    expect(booked.transferFunding).toEqual([]);
    expect(booked.steps).toMatchObject([{ kind: 'weekly', accountId: 'life', delta: -9000 }]);
  });

  it('после перехода недели вычитает только ещё не понесённые недельные расходы', () => {
    const wednesday = '2026-12-09';
    const state = funds(true, { reserve: 1000, life: 7500 });
    const spend: Expense = { id: 'purchase', amount: 2500, category: 'groceries', source: 'life', date: monday, createdAt: '' };
    state.expenses = [spend];
    const forecast = coverage(state, wednesday, 'cautious', wednesday);
    expect(forecast.start).toBe(8500);
    expect(forecast.accountByDay?.[wednesday]).toEqual({ reserve: 1000, life: 1000 });
    expect(forecast.byDay[wednesday]).toBe(2000);
    expect(forecast.steps).toMatchObject([{ kind: 'weekly', accountId: 'life', delta: -6500 }]);
  });

  it('не финансирует расходы недели из денег на карте, выделенных под обязательство', () => {
    const state = funds(true);
    state.lifeAvailable = 8500;
    state.held = [{ key: 'bill', accountId: 'life', date: sunday, amount: 1500 }];
    const forecast = coverage(state, monday, 'cautious', monday);
    expect(forecast.accountRisk).toMatchObject({ accountId: 'life', amount: 500, reason: 'insufficient' });
    expect(forecast.accountByDay?.[monday]).toEqual({ reserve: 1000, life: 1500 });
  });

  it('не относит лишнюю нераспределённую часть пополнения к расходам недели', () => {
    const state = funds(true, { reserve: 0, life: 11000 });
    state.lifeAvailable = 10000;
    state.cal.accountBook!.operations = [{ ...transfer, amount: 10000, weeklyExcess: 1000 }];
    const forecast = coverage(state, monday, 'base', monday);
    expect(forecast.steps).toMatchObject([{ kind: 'weekly', accountId: 'life', delta: -9000 }]);
    expect(forecast.accountByDay?.[monday]).toEqual({ reserve: 0, life: 2000 });
  });

  it('в неделе моста планирует только утверждённую сумму из резерва', () => {
    const state = funds(false);
    state.bridge = { card: 'bridge-card', cap: 3000, weeks: [{ monday, fromCredit: 3000, fromReserve: 6000 }] };
    state.cal.bridge = state.bridge;
    const forecast = coverage(state, sunday, 'base', sunday);
    expect(forecast.steps).toMatchObject([{ kind: 'weekly', accountId: 'reserve', delta: -6000 }]);
    expect(forecast.accountByDay?.[sunday]).toEqual({ reserve: 4000, life: 1000 });
  });

  it('раздельные даты пополнения не уменьшают общие расходы на будущую неделю', () => {
    const state = funds(false);
    state.cal.overrides = { [transfer.eventKey!]: { amount: 6000 } };
    state.cal.oneOff = [{ ...payment, key: 'late-week-funding', date: '2026-12-11',
      amount: 3000, projection: 'internal_transfer' }];
    const forecast = coverage(state, sunday, 'base', '2026-12-11');
    expect(forecast.steps).toHaveLength(1);
    expect(forecast.steps[0]).toMatchObject({ kind: 'weekly', accountId: 'reserve', delta: -9000 });
    expect(forecast.byDay['2026-12-11']).toBe(2000);
  });

  it('отделяет позднее подтверждение от плана и не считает прошлые покупки дважды', () => {
    const tuesday = '2026-12-08';
    const state = funds(true, { reserve: 1000, life: 8700 });
    state.cal.accountBook!.operations = [{ ...transfer, date: tuesday }];
    state.marks[transfer.eventKey!] = { ...state.marks[transfer.eventKey!], paidDate: tuesday };
    state.expenses = [{ id: 'early-shop', amount: 1300, category: 'groceries', source: 'life', date: monday, createdAt: '' }];
    const forecast = coverage(state, tuesday, 'base', tuesday);
    expect(forecast.start).toBe(9700);
    expect(forecast.steps).toMatchObject([{ kind: 'weekly', accountId: 'life', delta: -7700 }]);
    expect(forecast.accountByDay?.[tuesday]).toEqual({ reserve: 1000, life: 1000 });
  });

  it('не вычитает расходы уже пополненной текущей недели из её же доступных денег', () => {
    const state = funds(true, { reserve: 0, life: 9000 });
    state.cal.weeklyOverrides.push({ from: '2026-12-14', to: '2026-12-20', amount: 9000 });
    state.cal.oneOff = [{ ...salary, date: '2026-12-14' }];
    const saturday = '2026-12-12';
    expect(positionBeforeIncome(state, saturday).available).toBe(0); // До зарплаты нужно профинансировать новую неделю.
    state.cal.oneOff = [{ ...salary, date: '2026-12-11' }];
    const wednesday = '2026-12-09';
    expect(positionBeforeIncome(state, wednesday).available).toBe(9000);
  });
});

it('суммирует мелкие платежи без погрешности в месячной сводке и календаре', async () => {
  const { monthDays } = await import('./coverage');
  const charges = Array.from({ length: 100 }, (_, index) => ({
    ...payment, key: `cent-${index}`, date, accountId: 'reserve', amount: 0.01,
  }));
  const forecast = coverage(input(charges, { life: 40, reserve: 100 }), date, 'cautious', date);
  expect(forecast.byDay[date]).toBe(139);
  expect(forecast.months).toMatchObject([{ payments: 1, net: -1 }]);
  expect(monthDays(charges, {}, forecast, date.slice(0, 7), date).find(row => row.date === date)).toMatchObject({ out: 1, sum: -1 });
});

it.each(['snapshot_edit', 'journal_integrity'] as const)('приостанавливает рекомендации по досрочке до сверки %s', kind => {
  const state = input([], undefined);
  const facts = { card: 1000, lifeAvailable: 1000, reserve: 380000, reserveVerified: true, incomeOnCard: 0, heldOnCard: 0 };
  const initial = { ...state.cal, marks: state.marks, expenses: state.expenses };
  expect(safePrepayment(coverageInput(initial, facts), date, 'reserve')).toBeGreaterThan(0);
  const model = coverageInput(initial, { ...facts, reconciliation: [{ kind, operationId: 'review', accountId: 'life', date, amount: 100 }] });
  expect(model.unresolvedCash).toBe(true);
  expect(safePrepayment(model, date, 'reserve')).toBe(0);
});
