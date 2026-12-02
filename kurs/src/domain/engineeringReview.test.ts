import { describe, expect, it } from 'vitest';
import { appendOperations, captureSnapshot, debtProjection, EMPTY_BOOK, type AccountOperation } from './accounts';
import { coverage, positionBeforeIncome } from './coverage';
import type { ExchangeState } from './exchange';
import { dryRunFinanceMigration } from './financeMigration';
import { journalAccount, journalReview } from './journal';
import type { Debt, Expense } from './types';

const date = '2026-11-23';
const capturedAt = `${date}T13:00:00.000Z`;
const archive: ExchangeState = {
  debts: [], incomes: [], fixed: [], oneOff: [], templateFrom: '2026-01', marks: {},
  overrides: {}, weeklyOverrides: [{ from: date, to: '2026-11-29', amount: 10_000 }],
  plan: null, accountBook: EMPTY_BOOK, expenses: [], reserve: 10_000, savings: 0,
  cardBalance: { amount: 6_000, date, source: 'manual', kind: 'available' },
  closures: {}, checklist: [], checks: {}, strategy: [], rules: [],
};

describe('повторная независимая финансовая сверка', () => {
  it('диагностика различает одинаковые ID разных счетов так же, как запись книги', () => {
    const prototype = { type: 'expense', status: 'confirmed', origin: 'bank', fundingSource: 'own',
      date, amount: 10, externalId: 'per-account-001' } as const;
    const life = { ...prototype, accountId: 'life', id: 'life-a' };
    const reserve = { ...prototype, accountId: 'reserve', id: 'reserve-a' };
    const entries = appendOperations([], [life, reserve]);
    expect(entries).toHaveLength(2);
    const input = { ...archive, reserveLog: [] };
    expect(journalReview(input, entries, date)).toEqual([]);
    expect(journalReview(input, [...entries, { ...life, id: 'same-bank-record' }], date)).toMatchObject([
      { kind: 'journal_integrity', operationId: 'same-bank-record' },
    ]);
  });

  it('следующая сверка после списания завершает спор об исходной авторизации', () => {
    const hold = { id: 'hold', type: 'expense', status: 'confirmed', origin: 'bank', fundingSource: 'own',
      accountId: 'life', date, amount: 100, authorization: true } as const;
    const booked = appendOperations([hold], [{ ...hold, authorization: undefined, amount: 120 }]);
    const held = { snapshotId: 'hold-review', amount: 900, date, kind: 'available' as const,
      includedIds: [hold.id], capture: captureSnapshot('held', capturedAt, true, [hold.id]) };
    expect(journalAccount(booked, 'life', held, date)).toMatchObject({ expected: 900, issues: [{ effect: -20 }] });
    const settled = { ...held, snapshotId: 'booked-review', amount: 880,
      capture: captureSnapshot('booked', capturedAt, true, []) };
    expect(journalAccount(booked, 'life', settled, date)).toMatchObject({ expected: 880, issues: [] });
  });

  it('прогноз учитывает остаток утверждённой недели сверх подтверждённого частичного пополнения', () => {
    const funding: AccountOperation = { id: 'partial-weekly', date, type: 'transfer',
      status: 'confirmed', origin: 'manual', fundingSource: 'own', accountId: 'reserve',
      toAccountId: 'life', amount: 6_000, purpose: 'weekly', eventKey: `wk:${date}`, weeklyCarry: 0 };
    const marks = { [`wk:${date}`]: { at: capturedAt, done: true, paidDate: date, amount: 6_000 } };
    const cal = { ...archive, marks, accountBook: { ...EMPTY_BOOK, paymentRouting: 'life' as const, operations: [funding] } };
    const tuesday = '2026-11-24';
    const forecast = coverage({ cal, marks, reserve: 10_000, debts: [], expenses: [],
      cash: { reserve: 10_000, life: 6_000 }, lifeAvailable: 6_000 }, tuesday, 'base', tuesday);
    expect(forecast.steps.filter(row => row.kind === 'weekly').reduce((sum, row) => sum + row.delta, 0)).toBe(-10_000);
    expect(forecast.accountByDay?.[tuesday]).toEqual({ reserve: 6_000, life: 0 });
    expect(forecast.byDay[tuesday]).toBe(6_000);
    const smallReserve = { cal: { ...cal, oneOff: [{ key: 'salary', date: tuesday, kind: 'income' as const,
      dateMode: 'exact' as const, incomeKind: 'salary' as const, title: 'Зарплата', amount: 1_000 }] },
      marks, reserve: 3_000, debts: [], expenses: [], cash: { reserve: 3_000, life: 6_000 }, lifeAvailable: 6_000 };
    expect(positionBeforeIncome(smallReserve, tuesday)).toMatchObject({ available: 0,
      accountRisk: { accountId: 'reserve', reason: 'insufficient', amount: 1_000 } });
  });

  it('прогноз не расходует нераспределённую часть перевода на недельный бюджет', () => {
    const funding: AccountOperation = { id: 'partial-with-excess', date, type: 'transfer', status: 'confirmed',
      origin: 'manual', fundingSource: 'own', accountId: 'reserve', toAccountId: 'life', amount: 6_000,
      purpose: 'weekly', eventKey: `wk:${date}`, weeklyCarry: 0, weeklyExcess: 2_000 };
    const marks = { [`wk:${date}`]: { at: capturedAt, done: true, paidDate: date, amount: 6_000 } };
    const cal = { ...archive, marks, accountBook: { ...EMPTY_BOOK, paymentRouting: 'life' as const, operations: [funding] } };
    const forecast = coverage({ cal, marks, reserve: 10_000, debts: [], expenses: [],
      cash: { reserve: 10_000, life: 6_000 }, lifeAvailable: 4_000 }, date, 'base', date);
    expect(forecast.steps.filter(row => row.kind === 'weekly').reduce((sum, row) => sum + row.delta, 0)).toBe(-10_000);
    expect(forecast.accountByDay?.[date]).toEqual({ reserve: 4_000, life: 2_000 });
  });

  it('долг учитывает только разницу между включённым удержанием и окончательным списанием', () => {
    const hold = { id: 'credit-hold', type: 'credit_purchase', status: 'confirmed', origin: 'bank', fundingSource: 'borrowed',
      accountId: 'credit', debtId: 'credit', expenseId: 'purchase', date, amount: 100, authorization: true } as const;
    const debt = { id: 'credit', balance: 100, bankBalance: { amount: 100, date, kind: 'available',
      includedIds: [hold.id], capture: captureSnapshot('held', capturedAt, true, [hold.id]) } } as Debt;
    const bank = (newDate: string) => ({ ...EMPTY_BOOK, operations: appendOperations([hold],
      [{ ...hold, authorization: undefined, amount: 120, date: newDate }]) });
    const next = '2026-11-24';
    expect(debtProjection(debt, [], bank(next), next)).toMatchObject({ estimated: 120, delta: 20, snapshotIssues: [] });
    expect(debtProjection(debt, [], bank(date), date)).toMatchObject({ estimated: 100, snapshotIssues: [{ effect: 20 }] });
  });

  it('отклоняет миграцию, которая сохраняет денежные сводки, но теряет исторический факт', () => {
    const historical: Expense = { id: 'old-expense', date: '2026-01-01', amount: 25, category: 'transport',
      source: 'life', origin: 'manual', createdAt: '2026-01-01T13:00:00.000Z' };
    const source = { ...archive, expenses: [historical], imports: [{ snapshot: archive, id: 'rollback-copy' }] };
    expect(dryRunFinanceMigration(source, date)).toMatchObject({ canCommit: true });
    expect(dryRunFinanceMigration(source, date, { ...source, expenses: [] })).toMatchObject({
      sameMoney: true, canCommit: false,
    });
    expect(dryRunFinanceMigration(source, date, { ...source, imports: [] })).toMatchObject({
      sameMoney: true, canCommit: false,
    });
  });
});
