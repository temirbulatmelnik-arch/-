import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_BOOK, LIFE_ACCOUNT, RESERVE_ACCOUNT, type AccountOperation } from '../domain/accounts';
import { eventsBetween } from '../domain/calendar';
import { coverage, coverageInput, safePrepayment } from '../domain/coverage';
import { applyExchange, buildExchange, exchangeRevision, prepareExchange, previewExchange, type ExchangeFile } from '../domain/exchange';
import { budgetWithCarry, moscowClock, paymentPreparations, preparationDue } from '../domain/funds';
import { buildIcs, calendarTest } from '../domain/ics';
import { ledger } from '../domain/ledger';
import { MIGRATION_BACKUP_KEY } from './financeStorage';
import type { CalEvent } from '../domain/types';

const day = '2026-11-30';
const at = day + 'T16:00:00.000Z';
const next = '2026-12-01';
const base = { ready: true, cardBalance: { amount: 1760, date: day, at, source: 'manual' },
  reserve: 60000.66, reserveLog: [{ id: 'reserve-start', date: day, at, abs: true, amount: 60000.66, note: 'Сверка' }],
  weeklyOverrides: [{ from: day, to: '2026-12-06', amount: 10500 }], templateFrom: '2027-01',
  marks: {}, accountBook: EMPTY_BOOK };
const split: CalEvent = { key: 'payment-1', kind: 'payment', title: 'Рассрочка', accountId: LIFE_ACCOUNT, amount: 25184, date: next, dateMode: 'exact' };
const unknown: CalEvent = { key: 'payment-unknown', kind: 'payment', title: 'Минимум', amount: 18926.71,
  date: '2026-12-02', dateMode: 'until' };
const salary: CalEvent = { key: 'inc:salary:2026-11', kind: 'income', incomeKind: 'salary', title: 'Зарплата',
  amount: 53513, accountId: LIFE_ACCOUNT, date: day, dateMode: 'exact' };

const storage = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
};

async function open(overrides = {}) {
  storage.set('kurs', JSON.stringify({ version: 5, state: { ...base, oneOff: [split, unknown, salary], ...overrides } }));
  vi.resetModules();
  return (await import('./store')).useStore;
}

describe('подготовка обязательств и движение между счетами', () => {
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('window', { localStorage });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(day + 'T17:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('переводит утверждённые 10 500 и сохраняет свободный остаток 1 760', async () => {
    const store = await open();
    const s = store.getState;
    const before = ledger(s());
    expect(before.lifeAvailable).toBe(1760);
    expect(s().confirmWeeklyTransfer('wk:2026-11-30', 8740)).toBe(false);
    expect(s().confirmWeeklyTransfer('wk:2026-11-30', 10500)).toBe(true);
    expect(s().confirmWeeklyTransfer('wk:2026-11-30', 10500)).toBe(false);
    const after = ledger(s());
    expect(after).toMatchObject({ card: 12260, lifeAvailable: 12260, reserve: 49500.66 });
    expect(after.card! + after.reserve).toBeCloseTo(before.card! + before.reserve, 2);
    expect(s().accountBook.operations).toMatchObject([{ type: 'transfer', purpose: 'weekly', weeklyCarry: 1760 }]);
    expect(budgetWithCarry(s().debts, s().weeklyOverrides, s().accountBook.operations)[0].amount).toBe(12260);
    expect(buildExchange(s(), day).status?.week).toMatchObject({ limit: 12260, spent: 0 });
    expect(s().expenses).toEqual([]);
  });

  it('проводит прямое погашение из резерва с подтверждённым порядком относительно банковской точки', async () => {
    const debt = { id: 'credit-pay', name: 'Учебная кредитка', short: 'Карта', kind: 'card', balance: 10000, startBalance: 10000,
      rate: 0, dueDay: 1, rule: { type: 'fixed', amount: 500 }, frozen: true, order: 1, closed: false };
    const payment = { ...split, debtId: debt.id, amount: 500 };
    const store = await open({ debts: [debt], oneOff: [payment],
      reserveLog: [{ ...base.reserveLog[0], at: undefined }] });
    const s = store.getState;
    const input = { id: 'direct', event: payment, action: 'pay', amount: 600.04, date: day, account: RESERVE_ACCOUNT } as const;
    const before = ledger(s());
    expect(s().recordObligation(input)).toBe(false);
    expect(s().recordObligation({ ...input, afterSnapshot: true })).toBe(true);
    expect(s().recordObligation({ ...input, id: 'from-calendar', afterSnapshot: true })).toBe(false);
    const after = ledger(s());
    expect(after).toMatchObject({ card: before.card, lifeAvailable: before.lifeAvailable, reserve: 59400.62 });
    expect(after.totalCash).toBe(61160.62);
    expect(after.reconciliation.some(issue => issue.kind === 'snapshot_order')).toBe(false);
    expect(after.debtBalances[debt.id]).toMatchObject({ estimated: 10000, unknownPrincipal: 600.04 });
    expect(s().marks[payment.key]).toMatchObject({ paidFrom: 'reserve', amount: 600.04 });
    expect(s().voidOperation(input.id)).toBe(true);
    expect(ledger(s()).totalCash).toBe(before.totalCash);
    expect(s().accountBook.operationChanges?.some(change => change.after?.status === 'voided')).toBe(true);
  });

  it('проводит подготовку, довзнос, частичную оплату ниже плана, окончательное списание и возврат', async () => {
    const store = await open();
    const s = store.getState;
    const action = (id: string, operation: 'prepare' | 'pay' | 'return', amount: number, partial = false) =>
      s().recordObligation({ id, action: operation, event: split, amount, date: day, account: LIFE_ACCOUNT, afterSnapshot: true, partial });
    const before = ledger(s());
    expect(action('prep', 'prepare', 25184)).toBe(true);
    expect(action('repeat', 'prepare', 25184)).toBe(false);
    expect(action('bad-pay', 'pay', 26000)).toBe(false);
    expect(action('difference', 'prepare', 26000)).toBe(true);
    expect(s().accountBook.operations.at(-1)?.amount).toBe(816);
    expect(ledger(s())).toMatchObject({ totalCash: before.totalCash, heldOnCard: 26000, lifeAvailable: 1760 });
    expect(action('part', 'pay', 10000, true)).toBe(true);
    expect(action('part', 'pay', 10000, true)).toBe(false);
    expect(eventsBetween(s(), next, next)[0]).toMatchObject({ amount: 15184, originalAmount: 25184 });
    expect(s().marks[split.key]).toBeUndefined();
    expect(action('done', 'pay', 15000)).toBe(true);
    expect(action('same-from-other-screen', 'pay', 15000)).toBe(false);
    expect(action('back', 'return', 1000)).toBe(true);
    expect(ledger(s())).toMatchObject({ reserve: 35000.66, card: 1760, lifeAvailable: 1760, heldOnCard: 0 });
    expect(s().marks[split.key]).toMatchObject({ done: true, amount: 25000 });
    expect(buildExchange(s(), day).calendar?.find(row => row.key === split.key)).toMatchObject({ amount: 25184, paid: 25000 });
    const saved = s().exportData();
    expect(s().importData(JSON.parse(saved))).toBe(true);
    expect(ledger(s())).toMatchObject({ reserve: 35000.66, lifeAvailable: 1760, heldOnCard: 0 });
    expect(s().voidOperation('done')).toBe(true);
    expect(eventsBetween(s(), next, next)[0].amount).toBe(15184);
  });

  it('удерживает частичное пополнение, пересчитывает довзнос и списывает деньги только с карты', async () => {
    const store = await open();
    const s = store.getState;
    expect(s().fundPayment('t1', 'reserve', [split.key], next, LIFE_ACCOUNT, 5000, day)).toBe(true);
    expect(s().fundPayment('t1', 'reserve', [split.key], next, LIFE_ACCOUNT, 5000, day)).toBe(false);
    let led = ledger(s());
    expect(led).toMatchObject({ card: 6760, lifeAvailable: 1760, heldOnCard: 5000, reserve: 55000.66 });
    expect(paymentPreparations([split, unknown], s().marks, led.heldForPayments, led.reserve))
      .toMatchObject([{ total: 25184, prepared: 5000, toFund: 20184, remindDate: day }, { toFund: null }]);
    expect(s().fundPayment('t2', 'reserve', [split.key], next, LIFE_ACCOUNT, 20184, day)).toBe(true);
    expect(ledger(s())).toMatchObject({ card: 26944, lifeAvailable: 1760, heldOnCard: 25184, reserve: 34816.66 });
    vi.setSystemTime(new Date(next + 'T12:00:00Z'));
    s().markEvent(split, true, 25184, 'card', { accountId: LIFE_ACCOUNT, paidDate: next });
    s().markEvent(split, true, 25184, 'card', { accountId: LIFE_ACCOUNT, paidDate: next });
    led = ledger(s());
    expect(led).toMatchObject({ card: 1760, lifeAvailable: 1760, heldOnCard: 0, reserve: 34816.66 });
    expect(s().accountBook.operations.map(op => op.type)).toEqual(['transfer', 'transfer', 'expense']);
    expect(s().marks[split.key]).toMatchObject({ done: true, amount: 25184, paidDate: next });
  });

  it('сохраняет просрочку и остаток после частичного списания или изменения суммы', async () => {
    const store = await open();
    const s = store.getState;
    s().fundPayment('t', 'reserve', [split.key], next, LIFE_ACCOUNT, 25184, day);
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
    expect(s().marks[split.key]).toBeUndefined();
    expect(ledger(s()).heldOnCard).toBe(25184);
    s().markEvent(split, true, 8000, 'card', { accountId: LIFE_ACCOUNT, partialId: 'part', paidDate: next });
    s().markEvent(split, true, 8000, 'card', { accountId: LIFE_ACCOUNT, partialId: 'part', paidDate: next });
    expect(s().marks[split.key]).toBeUndefined();
    let remaining = eventsBetween(s(), next, next).find(e => e.key === split.key)!;
    expect(remaining.amount).toBe(17184);
    s().setOverride(split.key, { amount: 23184, date: '2026-12-03' });
    remaining = eventsBetween(s(), next, '2026-12-03').find(e => e.key === split.key)!;
    expect(remaining.amount).toBe(15184);
    s().markEvent(remaining, true, 15184, 'card', { accountId: LIFE_ACCOUNT, paidDate: '2026-12-02' });
    expect(ledger(s())).toMatchObject({ heldOnCard: 2000, lifeAvailable: 1760 });
    expect(s().marks[split.key].amount).toBe(23184);
    expect(s().returnEarmark('return', LIFE_ACCOUNT, split.key, 2000, '2026-12-02')).toBe(true);
    expect(ledger(s())).toMatchObject({ heldOnCard: 0, lifeAvailable: 1760, reserve: 36816.66 });
  });

  it('оставляет необъяснённый излишек банковского остатка вне недельных денег', async () => {
    const store = await open();
    store.getState().setCardBalance({ amount: 2160.41, date: day, source: 'manual' });
    expect(ledger(store.getState())).toMatchObject({ card: 2160.41, lifeAvailable: 1760, unassignedOnCard: 400.41 });
  });

  it('изолирует фактическую зарплату и сохраняет назначение после новой сверки', async () => {
    const store = await open();
    const s = store.getState;
    s().markEvent(salary, true, salary.amount);
    s().markEvent(salary, true, salary.amount);
    expect(ledger(s())).toMatchObject({ card: 55273, lifeAvailable: 1760, incomeOnCard: 53513 });
    s().setCardBalance({ amount: 55273, date: day, source: 'manual' });
    expect(ledger(s()).incomeOnCard).toBe(53513);
    expect(s().sweepIncome('sweep', LIFE_ACCOUNT, 53513, day)).toBe(true);
    expect(s().sweepIncome('sweep', LIFE_ACCOUNT, 53513, day)).toBe(false);
    expect(ledger(s())).toMatchObject({ card: 1760, lifeAvailable: 1760, incomeOnCard: 0, reserve: 113513.66 });
    expect(s().accountBook.operations.map(op => op.type)).toEqual(['income', 'transfer']);
  });

  it('оставляет прежние назначения в данных, а новые операции ведёт через карту жизни', async () => {
    const other = { ...split, accountId: 'known' };
    const store = await open({ oneOff: [other, salary], accountBook: { ...EMPTY_BOOK,
      paymentAccounts: { [other.key]: 'known' },
      accounts: [{ id: 'known', name: 'Прежний счёт', balance: { amount: 0, date: day, at } }] } });
    const s = store.getState;
    expect(s().accountBook.paymentAccounts[other.key]).toBe('known');
    expect(eventsBetween(s(), next, next).find(e => e.key === split.key)?.accountId).toBe(LIFE_ACCOUNT);
    s().markEvent(salary, true, salary.amount);
    expect(s().fundPayment('old', 'via', [other.key], next, 'known', 5000, day)).toBe(false);
    expect(s().fundPayment('a', 'allocate', [other.key], next, LIFE_ACCOUNT, 3500, day)).toBe(true);
    expect(ledger(s())).toMatchObject({ card: 55273, lifeAvailable: 1760, heldOnCard: 3500, incomeOnCard: 50013 });
    expect(s().keepIncomeForWeek('week-part', 1000, day)).toBe(true);
    expect(s().keepIncomeForWeek('week-part', 1000, day)).toBe(false);
    expect(ledger(s())).toMatchObject({ card: 55273, reserve: 60000.66, lifeAvailable: 2760, heldOnCard: 3500, incomeOnCard: 49013 });
    expect(s().voidOperation('week-part')).toBe(true);
    expect(ledger(s())).toMatchObject({ lifeAvailable: 1760, incomeOnCard: 50013 });
  });

  it('проводит аванс, перевод в резерв, напоминание, подготовку и списание Сплита ровно по одному разу', async () => {
    const advance = { ...salary, key: 'inc:advance:2026-11', date: day, amount: 43783, incomeKind: 'advance' as const };
    const canonical = { ...split, key: 'pay:yandex-split:2026-12', debtId: 'yandex-split' };
    const debt = { id: 'yandex-split', balance: 100000, rate: 0, rule: { type: 'fixed', amount: 25184 }, name: 'Сплит', short: 'Сплит',
      kind: 'split', dueDay: 1, order: 1, closed: false };
    const store = await open({ oneOff: [canonical, advance], debts: [debt] });
    const s = store.getState;
    vi.setSystemTime(new Date(day + 'T16:30:00Z'));
    s().markEvent(advance, true);
    s().markEvent(advance, true);
    expect(ledger(s())).toMatchObject({ card: 45543, lifeAvailable: 1760, reserve: 60000.66, incomeOnCard: 43783 });
    const waiting = buildExchange(s(), day).status as { proposedTransfers: { kind: string; amount: number }[] };
    expect(waiting.proposedTransfers).toContainEqual(expect.objectContaining({ kind: 'sweep', amount: 43783 }));
    expect(s().sweepIncome('move-to-reserve', LIFE_ACCOUNT, 43783, day)).toBe(true);
    expect(s().sweepIncome('move-to-reserve', LIFE_ACCOUNT, 43783, day)).toBe(false);
    expect(ledger(s())).toMatchObject({ card: 1760, lifeAvailable: 1760, reserve: 103783.66, incomeOnCard: 0 });
    const event = eventsBetween(s(), next, next).find(e => e.key === canonical.key)!;
    const [group] = paymentPreparations([event], s().marks, [], 103783.66);
    expect(group).toMatchObject({ remindDate: day, toFund: 25184, accountId: LIFE_ACCOUNT });
    expect(preparationDue(group, moscowClock(), '20:00')).toBe(false);
    vi.setSystemTime(new Date(day + 'T17:00:00Z'));
    expect(preparationDue(group, moscowClock(), '20:00')).toBe(true);
    expect(s().fundPayment('set-aside', 'reserve', [event.key], next, LIFE_ACCOUNT, 25184, day)).toBe(true);
    expect(s().fundPayment('duplicate', 'reserve', [event.key], next, LIFE_ACCOUNT, 25184, day)).toBe(false);
    expect(ledger(s())).toMatchObject({ card: 26944, lifeAvailable: 1760, reserve: 78599.66, heldOnCard: 25184 });
    vi.setSystemTime(new Date(next + 'T07:00:00Z'));
    s().markEvent(event, true);
    s().markEvent(event, true);
    expect(ledger(s())).toMatchObject({ card: 1760, lifeAvailable: 1760, reserve: 78599.66, heldOnCard: 0 });
    expect(s().accountBook.operations.map(op => op.type)).toEqual(['income', 'transfer', 'transfer', 'debt_payment']);
    expect(coverage(coverageInput(s(), ledger(s())), next, 'base', '2026-12-02').steps.some(step => step.key === event.key)).toBe(false);
    vi.resetModules();
    const restored = (await import('./store')).useStore.getState();
    expect(ledger(restored)).toMatchObject({ card: 1760, lifeAvailable: 1760, reserve: 78599.66, heldOnCard: 0 });
    const exportFile = buildExchange(restored, next);
    expect(exportFile.accountBook?.operations).toEqual(restored.accountBook.operations);
    expect(exportFile.calendar?.find(row => row.key === event.key)).toMatchObject({ done: true, paid: 25184, accountId: LIFE_ACCOUNT });
  });

  it('исправляет подтверждение и выдерживает повторный импорт файла без возрождения списания', async () => {
    const store = await open();
    const s = store.getState;
    expect(s().fundPayment('prep', 'reserve', [split.key], next, LIFE_ACCOUNT, split.amount, day)).toBe(true);
    vi.setSystemTime(new Date(next + 'T07:00:00Z'));
    s().markEvent(split, true);
    const oldOp = s().accountBook.operations.find(op => op.eventKey === split.key)!;
    expect(s().voidOperation('prep')).toBe(false);
    expect(s().voidOperation(oldOp.id)).toBe(true);
    expect(ledger(s())).toMatchObject({ card: 26944, lifeAvailable: 1760, reserve: 34816.66, heldOnCard: 25184 });
    const old: ExchangeFile = { app: 'kurs-exchange', version: 2, protocolVersion: '2.8', from: 'chat',
      baseRevision: exchangeRevision(s()), patchId: 'old-payment', accountBook: { operations: [oldOp] } };
    expect(prepareExchange(old, s(), next)).toMatchObject({ errors: [], patch: {} });
    expect(prepareExchange(old, s(), next)).toMatchObject({ errors: [], patch: {} });
    expect(s().marks[split.key]).toBeUndefined();
    s().markEvent(split, true);
    expect(ledger(s())).toMatchObject({ card: 1760, lifeAvailable: 1760, reserve: 34816.66, heldOnCard: 0 });
    expect(s().accountBook.operations.filter(op => op.eventKey === split.key).map(op => op.status)).toEqual(['voided', 'confirmed']);
  });

  it('сохраняет 0.5.2, хранит локальную копию, переносит назначения через JSON 2.7 один раз', async () => {
    const source = await open({ checks: { kept: { done: true, at } } });
    expect(JSON.parse(storage.get(MIGRATION_BACKUP_KEY)!).version).toBe(5);
    source.getState().fundPayment('t', 'reserve', [split.key], next, LIFE_ACCOUNT, 5000, day);
    const copy = JSON.parse(source.getState().exportData());
    expect(copy.checks.kept.done).toBe(true);
    const ops = source.getState().accountBook.operations;
    const file: ExchangeFile = { app: 'kurs-exchange', version: 2, protocolVersion: '2.7', accountBook: { operations: ops } };
    vi.resetModules();
    const restored = (await import('./store')).useStore;
    expect(ledger(restored.getState()).heldOnCard).toBe(5000);
    storage.clear();
    const target = await open();
    const patch = applyExchange(file, target.getState(), day, new Set(['accountBook']), () => 'import');
    target.getState().applySync(patch, 'Помечено');
    expect(previewExchange(file, target.getState(), day)).toEqual([]);
    expect(target.getState().marks[split.key]).toBeUndefined();
    expect(ledger(target.getState())).toMatchObject({ lifeAvailable: 1760, heldOnCard: 5000, reserve: 55000.66 });
    target.getState().rollbackImport(target.getState().imports[0].id);
    expect(ledger(target.getState())).toMatchObject({ lifeAvailable: 1760, heldOnCard: 0, reserve: 60000.66 });
  });

  it('не обещает использовать недельные деньги для платежа и сохраняет отдельный риск маршрута', async () => {
    const store = await open({ cardBalance: { ...base.cardBalance, amount: 10500 } });
    const s = store.getState();
    const led = ledger(s);
    expect(paymentPreparations([split, unknown], s.marks, led.heldForPayments, led.reserve)[0].toFund).toBe(25184);
    const input = coverageInput(s, led);
    const result = coverage(input, day, 'base', '2026-12-02');
    expect(result.paymentFunding?.find(p => p.key === split.key)).toMatchObject({ fromReserve: 25184, held: 0, prepareBy: day });
    expect(result.paymentFunding?.find(p => p.key === unknown.key)).toMatchObject({ accountId: LIFE_ACCOUNT, fromReserve: 18926.71, shortfall: 18926.71 });
    expect(result.steps.filter(step => step.key === split.key).map(step => step.delta)).toEqual([-25184]);
    expect(safePrepayment(input, day, RESERVE_ACCOUNT)).toBe(0);
  });
});

describe('уведомление Календаря iPhone', () => {
  it('объединяет списания со счёта и назначает сигнал на 20:00 МСК с переходом месяца', () => {
    const items = [split, { ...split, key: 'payment-2', amount: 400 }, unknown];
    const weekly: CalEvent = { key: 'wk:2026-11-30', date: '2026-11-29', dateMode: 'exact', title: 'Неделя', kind: 'weekly', amount: 10500 };
    const groups = paymentPreparations(items, {}, [], 20000);
    expect(groups).toHaveLength(2);
    const out = buildIcs([...items, weekly], { hideAmounts: true, remindDays: [1], time: '10:00',
      now: new Date('2026-11-28T09:00:00Z'), preparation: { groups, time: '20:00' } });
    expect(out.match(/DTSTART:20261130T170000Z/g)).toHaveLength(1);
    expect(out).toContain('DTSTART:20261201T170000Z');
    expect(out).toContain('DTSTART:20261129T170000Z');
    expect(out.match(/TRIGGER:PT0S/g)).toHaveLength(3);
    expect(out).not.toContain('25184');
    expect(moscowClock(new Date('2026-11-30T21:00:00Z'))).toEqual({ date: next, time: '00:00' });
    expect(calendarTest(new Date('2026-11-30T16:57:00Z'))).toContain('DTSTART:20261130T170000Z');
  });

  it('экспортирует системный вечерний сигнал о подтверждённом доходе', () => {
    const out = buildIcs([], { hideAmounts: true, remindDays: [], time: '10:00', baseUrl: 'https://example.com/kurs/',
      now: new Date('2026-11-30T10:00:00Z'), preparation: { time: '20:00', groups: [], sweepOn: day } });
    expect(out).toContain('DTSTART:20261130T170000Z');
    expect(out).toContain('kurs-payment=sweep%3Alife');
    expect(out).toContain('TRIGGER:PT0S');
  });

  it('не создаёт повторные напоминания о закрытом и уже подготовленном платеже', () => {
    const move: AccountOperation = { id: 't', date: day, at, status: 'confirmed', amount: split.amount,
      type: 'transfer', purpose: 'prepare', accountId: RESERVE_ACCOUNT, toAccountId: LIFE_ACCOUNT,
      fundingSource: 'own', origin: 'manual', shares: [{ key: split.key, amount: split.amount }] };
    const led = ledger({ ...base, now: day, accountBook: { ...EMPTY_BOOK, operations: [move] },
      checkups: [], cardBalance: { ...base.cardBalance, source: 'manual' }, expenses: [], oneOff: [split], debts: [], bridge: null });
    const groups = paymentPreparations([split], {}, led.heldForPayments, led.reserve);
    expect(groups[0].toFund).toBe(0);
    const out = buildIcs([split], { hideAmounts: false, remindDays: [1], time: '10:00',
      now: new Date('2026-11-28T09:00:00Z'), preparation: { groups, time: '20:00' } });
    expect(out).not.toContain('BEGIN:VALARM');
    expect(paymentPreparations([split], { [split.key]: { done: true, at } }, led.heldForPayments, led.reserve)).toEqual([]);
  });
});
