import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendOperations, EMPTY_BOOK, type AccountOperation } from './accounts';
import { coverage, coverageInput, COVERAGE_SCENARIOS } from './coverage';
import { today } from './dates';
import { applyExchange, buildExchange, exchangeRevision, prepareExchange, type ExchangeFile } from './exchange';
import { ledger } from './ledger';
import type { CalEvent, Debt, Expense } from './types';

const day = '2026-11-30';
const saved = day + 'T11:00:00.000Z';
const later = day + 'T11:30:00.000Z';
const storage = new Map<string, string>();
let failWrite = false;
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (failWrite) throw new DOMException('Учебная квота', 'QuotaExceededError');
    storage.set(key, value);
  },
  removeItem: (key: string) => storage.delete(key),
};
const purchase = (amount: number): Omit<Expense, 'id' | 'createdAt'> =>
  ({ date: day, amount, category: 'transport', source: 'life', origin: 'manual' });
const oldPurchase: Expense = { ...purchase(100), id: 'included-purchase', createdAt: day + 'T09:00:00.000Z' };
const base = {
  ready: true, cardBalance: { amount: 10000, date: day, source: 'manual', at: saved },
  reserve: 28125.43, reserveLog: [{ id: 'opening-reserve', date: day, at: saved, abs: true, amount: 28125.43, note: 'Учебная сверка' }],
  weeklyOverrides: [{ from: day, to: '2026-12-06', amount: 10100 }], templateFrom: '2027-01',
  accountBook: EMPTY_BOOK, expenses: [oldPurchase],
};
const captured = { amount: 10000, date: day, source: 'manual', kind: 'available',
  operationIds: ['expense:included-purchase'], includedExpenseIds: ['included-purchase'] };

async function loadStore() {
  vi.resetModules();
  return (await import('../store/store')).useStore;
}

async function open(overrides = {}) {
  storage.set('kurs', JSON.stringify({ version: 10, state: { ...base, ...overrides } }));
  return loadStore();
}

function expectSnapshot(state: ReturnType<Awaited<ReturnType<typeof loadStore>>['getState']>, cardMinor: number, spentMinor: number) {
  const projection = ledger({ ...state, now: day });
  expect(projection).toMatchObject({ card: cardMinor / 100, lifeAvailable: cardMinor / 100, reserve: 28125.43,
    totalCash: (cardMinor + 2812543) / 100, cardFunds: { balanceMinor: cardMinor, freeMinor: cardMinor } });
  const status = buildExchange(state, day).status;
  expect(status).toMatchObject({ lifeFree: cardMinor / 100, totalCash: (cardMinor + 2812543) / 100,
    week: { limit: 10100, spent: spentMinor / 100, left: (1010000 - spentMinor) / 100, cardLeft: cardMinor / 100 },
    ledger: { card: cardMinor / 100, reserve: 28125.43, cardFunds: { balanceMinor: cardMinor, freeMinor: cardMinor } } });
  expect(projection.reconciliation.filter(issue => issue.kind === 'snapshot_order')).toEqual([]);
}

type IncidentReading = { cardMinor: number; lifeFreeMinor: number; reserveMinor: number; totalCashMinor: number;
  weeklyLeftMinor: number; weeklySpentMinor: number; heldMinor: number };
type IncidentFixture = {
  anchor: { date: string; amountMinor: number; includedCurrentWeekOperationIds: string[]; includedCurrentWeekExpenseIds: string[];
    notIncludedNewIds: string[] };
  initial: IncidentReading & { weeklyLimitMinor: number };
  previousCurrentWeekExpenses: Expense[];
  newExpenses: Expense[];
  expectedSteps: IncidentReading[];
};

describe('сверка банковского остатка на границе журнала', () => {
  beforeEach(() => {
    failWrite = false;
    storage.clear();
    vi.stubGlobal('window', { localStorage });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(saved));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('R01/R03/R06 применяет датированный снимок и проводит каждую новую покупку сразу, после повтора и перезапуска', async () => {
    const store = await open();
    const before = store.getState();
    const revision = exchangeRevision(before);
    const patch: ExchangeFile = { app: 'kurs-exchange', version: 2, protocolVersion: '2.9', from: 'chat', date: day,
      exportId: `${day}-${revision}`, baseRevision: revision, patchId: 'available-balance-test',
      bankCorrection: [{ key: 'life', oldValue: 10000, newValue: 10000, date: day, revision, availableSnapshot: true,
        includedOperationIds: ['expense:included-purchase'], source: 'Учебная выписка', reason: 'Проверка точки отсчёта' }] };
    expect(prepareExchange(patch, before, day).errors).toEqual([]);
    before.applySync(applyExchange(patch, before, day, null, () => 'sample'), 'Учебная сверка');
    expect(store.getState().cardBalance?.kind).toBe('available');
    expect(store.getState().cardBalance?.at).toBeUndefined();
    expectSnapshot(store.getState(), 1000000, 10000);
    vi.setSystemTime(new Date(later));
    for (const [amount, cardMinor, spentMinor] of [[95, 990500, 19500], [240, 966500, 43500], [46, 961900, 48100]]) {
      store.getState().addExpenses([purchase(amount)]);
      expectSnapshot(store.getState(), cardMinor, spentMinor);
    }
    expect(store.getState().cardBalance?.at).toBeUndefined();
    expect(prepareExchange(patch, store.getState(), day)).toMatchObject({ sections: [], errors: [] });
    const snapshot = store.getState();
    const backup = JSON.parse(snapshot.exportData());
    for (let i = 0; i < 2; i++) expect(store.getState().importData(backup)).toBe(true);
    const reloaded = (await loadStore()).getState();
    expect(reloaded.expenses.map(row => row.amount)).toEqual([100, 95, 240, 46]);
    expect(reloaded.accountBook.operations.map(row => row.id)).toEqual(snapshot.accountBook.operations.map(row => row.id));
    expectSnapshot(reloaded, 961900, 48100);
  });

  const incidentPath = process.env.KURS_INCIDENT_CASE;
  if (incidentPath) it('R01 воспроизводит контрольные значения из локальной контрольной фикстуры', async () => {
    const source = JSON.parse(readFileSync(incidentPath, 'utf8')) as IncidentFixture;
    const snapshot = source.anchor;
    const cardBalance = { date: snapshot.date, amount: snapshot.amountMinor / 100, source: 'manual', kind: 'available',
      operationIds: snapshot.includedCurrentWeekOperationIds, includedExpenseIds: snapshot.includedCurrentWeekExpenseIds };
    const original = { cardBalance,
      expenses: source.previousCurrentWeekExpenses, reserve: source.initial.reserveMinor / 100,
      reserveLog: [{ ...base.reserveLog[0], amount: source.initial.reserveMinor / 100 }],
      weeklyOverrides: [{ ...base.weeklyOverrides[0], amount: source.initial.weeklyLimitMinor / 100 }] };
    const store = await open(original);
    const expectReading = (state: ReturnType<typeof store.getState>, expected: IncidentReading) => {
      const status = buildExchange(state, snapshot.date).status;
      expect(status).toMatchObject({ lifeFree: expected.lifeFreeMinor / 100, totalCash: expected.totalCashMinor / 100,
        week: { limit: source.initial.weeklyLimitMinor / 100, spent: expected.weeklySpentMinor / 100,
          left: expected.weeklyLeftMinor / 100, cardLeft: expected.cardMinor / 100 },
        ledger: { card: expected.cardMinor / 100, reserve: expected.reserveMinor / 100,
          cardFunds: { balanceMinor: expected.cardMinor, freeMinor: expected.lifeFreeMinor, reservedMinor: expected.heldMinor } } });
      expect(status?.reconciliation?.filter(issue => issue.kind === 'snapshot_order')).toEqual([]);
      expect(state.cardBalance?.at).toBeUndefined();
    };
    expectReading(store.getState(), source.initial);
    for (const [index, sample] of source.newExpenses.entries()) {
      const { createdAt, id: _id, ...details } = sample;
      vi.setSystemTime(new Date(createdAt));
      store.getState().addExpenses([details]);
      expectReading(store.getState(), source.expectedSteps[index]);
    }
    expect(store.getState().expenses).toHaveLength(source.previousCurrentWeekExpenses.length + source.newExpenses.length);

    storage.clear();
    const reviewed = await open({ ...original, cardBalance: { ...cardBalance, excludedIds: snapshot.notIncludedNewIds },
      expenses: [...source.previousCurrentWeekExpenses, ...source.newExpenses] });
    expectReading(reviewed.getState(), source.expectedSteps.at(-1)!);
    expect(reviewed.getState().expenses.map(row => row.id)).toEqual([...source.previousCurrentWeekExpenses, ...source.newExpenses].map(row => row.id));
  });

  it('R03 восстанавливает старый снимок с явным подтверждением, что ручной расход в него не вошёл', async () => {
    const newPurchase: Expense = { ...purchase(143.18), id: 'new-manual-entry', createdAt: later };
    const store = await open({ cardBalance: { ...captured, excludedIds: [newPurchase.id] }, expenses: [oldPurchase, newPurchase] });
    expectSnapshot(store.getState(), 985682, 24318);
    expect(store.getState().cardBalance?.at).toBeUndefined();
  });

  it('R04 показывает неопределённость старого импорта и применяет ручную сверку ровно один раз', async () => {
    const imported: Expense = { ...purchase(100), id: 'review-purchase', origin: undefined, createdAt: later };
    const store = await open({ cardBalance: { amount: 10000, date: day, source: 'statement', kind: 'available',
      includedExpenseIds: ['included-purchase'] }, expenses: [imported, oldPurchase] });
    const projection = ledger({ ...store.getState(), now: day });
    expect(projection.card).toBe(10000);
    const issue = projection.reconciliation.find(row => row.operationId === 'expense:review-purchase');
    expect(issue).toMatchObject({ kind: 'snapshot_order', accountId: 'life', amount: 100, snapshotId: expect.any(String) });
    expect(store.getState().resolveSnapshotOrder('life', 'stale-snapshot', issue!.operationId, 'after')).toBe(false);
    expect(store.getState().resolveSnapshotOrder('life', issue!.snapshotId!, issue!.operationId, 'after')).toBe(true);
    expectSnapshot(store.getState(), 990000, 20000);
    const revision = exchangeRevision(store.getState());
    store.getState().resolveSnapshotOrder('life', issue!.snapshotId!, issue!.operationId, 'after');
    expect(exchangeRevision(store.getState())).toBe(revision);
    expectSnapshot((await loadStore()).getState(), 990000, 20000);
  });

  it('R04 отсутствие ID в списках и более позднее время ввода не доказывают момент импортированной покупки', async () => {
    const imported = { ...oldPurchase, id: 'bank-history', createdAt: later, origin: undefined };
    const store = await open({ cardBalance: captured, expenses: [oldPurchase, imported] });
    expect(ledger(store.getState())).toMatchObject({ card: 10000, reconciliation: [
      expect.objectContaining({ kind: 'snapshot_order', operationId: 'expense:bank-history', amount: 100 }),
    ] });
  });

  it('R04 новая сверка 2.9 без доказательства по одной из операций оставляет её на проверку', async () => {
    const unreviewed: Expense = { ...oldPurchase, id: 'unreviewed-expense', createdAt: later, origin: undefined };
    const store = await open({ expenses: [oldPurchase, unreviewed] });
    const before = store.getState();
    const revision = exchangeRevision(before);
    const patch: ExchangeFile = { app: 'kurs-exchange', version: 2, protocolVersion: '2.9', from: 'chat', date: day,
      exportId: `${day}-${revision}`, baseRevision: revision, patchId: 'partially-reviewed-balance-test',
      bankCorrection: [{ key: 'life', oldValue: 10000, newValue: 10000, date: day, revision, availableSnapshot: true,
        includedOperationIds: ['expense:included-purchase'], source: 'Учебная выписка', reason: 'Проверена одна строка' }] };
    expect(prepareExchange(patch, before, day).errors).toEqual([]);
    before.applySync(applyExchange(patch, before, day, null, () => 'sample'), 'Учебная сверка');
    expect(ledger(store.getState())).toMatchObject({ card: 10000, reconciliation: [
      expect.objectContaining({ kind: 'snapshot_order', operationId: 'expense:unreviewed-expense', amount: 100 }),
    ] });
  });

  it('R05 включает импортированную покупку в историю и бюджет без повторного списания по снимку', async () => {
    const imported = { ...oldPurchase, createdAt: later, origin: undefined };
    const store = await open({ cardBalance: { amount: 10000, date: day, source: 'statement', kind: 'available',
      includedExpenseIds: [imported.id] }, expenses: [imported] });
    expect(store.getState().expenses).toEqual([imported]);
    expectSnapshot(store.getState(), 1000000, 10000);
  });

  it('R02/R07/R08/R09 проводит две одинаковые покупки по разным ID и пересчитывает правку и отмену', async () => {
    const store = await open({ cardBalance: { ...captured, at: saved } });
    // Обе записи сделаны в одну миллисекунду, но это два разных подтверждения.
    store.getState().addExpenses([purchase(95), purchase(95)]);
    expectSnapshot(store.getState(), 981000, 29000);
    const ids = store.getState().expenses.slice(1).map(row => row.id);
    expect(new Set(ids).size).toBe(2);
    store.getState().updateExpense(ids[0], { amount: 120 });
    expectSnapshot(store.getState(), 978500, 31500);
    expect(store.getState().expenses[1].id).toBe(ids[0]);
    store.getState().removeExpense(ids[1]);
    expectSnapshot(store.getState(), 988000, 22000);
    expect(store.getState().accountBook.expenseChanges?.map(row => [row.before.id, row.after?.amount])).toEqual([
      [ids[0], 120], [ids[1], undefined],
    ]);
    expect(store.getState().accountBook.operations.map(row => row.type)).toEqual(['expense', 'expense']);
  });

  it('R10/R11 категория меняет бюджет, а попытка снять или изменить уже сверенный расход сохраняет финансовый факт', async () => {
    const store = await open({ cardBalance: captured });
    store.getState().updateExpense(oldPurchase.id, { category: 'fixed', budgetScope: 'separate' });
    expectSnapshot(store.getState(), 1000000, 0);
    const before = store.getState().expenses[0];
    store.getState().updateExpense(oldPurchase.id, { amount: 120 });
    expect(store.getState().expenses[0]).toEqual(before);
    expect(ledger(store.getState())).toMatchObject({ card: 10000, reconciliation: expect.arrayContaining([
      expect.objectContaining({ kind: 'snapshot_edit', operationId: 'expense:included-purchase' }),
    ]) });
    store.getState().removeExpense(oldPurchase.id);
    expect(store.getState().expenses).toHaveLength(1);
    const reloaded = (await loadStore()).getState();
    expect(ledger(reloaded)).toMatchObject({ card: 10000, reconciliation: expect.arrayContaining([
      expect.objectContaining({ kind: 'snapshot_edit', operationId: 'expense:included-purchase' }),
    ]) });
    expect(reloaded.accountBook.operations.map(row => row.type)).toEqual(['expense']);
  });

  it('R16/R19/R33 отделяет ожидаемые деньги, подтверждает один доход и использует тот же факт во всех сценариях', async () => {
    const regular: CalEvent = { key: 'inc:salary:2026-11', title: 'Учебная зарплата', date: day, kind: 'income',
      dateMode: 'exact', incomeKind: 'salary', confidence: 'regular', accountId: 'life', amount: 1000 };
    const conditional: CalEvent = { ...regular, key: 'inc:bonusYear:2026-12', title: 'Учебная премия',
      date: '2026-12-03', dateMode: 'approx', incomeKind: 'bonusYear', confidence: 'estimate', amount: 400 };
    const bill: CalEvent = { key: 'test-bill', title: 'Учебный платёж', date: '2026-12-02', kind: 'payment',
      dateMode: 'exact', accountId: 'reserve', amount: 300 };
    const plan: AccountOperation = { id: 'pending-transfer', type: 'transfer', date: '2026-12-01',
      status: 'planned', accountId: 'reserve', toAccountId: 'life', origin: 'manual', fundingSource: 'own', amount: 100 };
    const store = await open({ oneOff: [regular, conditional, bill], accountBook: { ...EMPTY_BOOK, operations: [plan] }, cardBalance: { ...captured, at: saved } });
    const s = store.getState;
    expectSnapshot(s(), 1000000, 10000);
    const fact = ledger(s()).totalCash;
    vi.setSystemTime(new Date(later));
    s().markEvent(regular, true, regular.amount);
    s().markEvent(regular, true, regular.amount);
    const led = ledger(s());
    expect(led).toMatchObject({ card: 11000, lifeAvailable: 10000, reserve: 28125.43, totalCash: 39125.43 });
    expect(s().accountBook.operations.filter(op => op.eventKey === regular.key)).toHaveLength(1);
    for (const scenario of COVERAGE_SCENARIOS) {
      const projected = coverage(coverageInput(s(), led), day, scenario, conditional.date);
      expect(projected.start).toBe(fact! + regular.amount);
      expect(projected.steps.filter(step => step.key === bill.key)).toHaveLength(1);
      expect(projected.steps.some(step => step.key === regular.key)).toBe(false);
      expect(projected.steps.some(step => step.key === conditional.key)).toBe(scenario === 'base');
    }
  });

  it('R18 покупка в кредит увеличивает оценку долга и недельные траты, сохраняя собственные деньги', async () => {
    const debt: Debt = { id: 'test-debt', name: 'Учебная кредитная карта', short: 'Карта', balance: 10000, startBalance: 10000,
      rate: 0, dueDay: 1, rule: { type: 'fixed', amount: 500 }, kind: 'card', frozen: true, order: 1, closed: false,
      bankBalance: { amount: 10000, date: day, at: saved, includedIds: [] } };
    const store = await open({ debts: [debt], cardBalance: { ...captured, at: saved } });
    vi.setSystemTime(new Date(later));
    store.getState().addExpenses([{ ...purchase(200), source: 'credit', creditCard: debt.id }]);
    const status = buildExchange(store.getState(), day).status;
    expect(status).toMatchObject({ totalCash: 38125.43, totalDebt: 10200, lifeFree: 10000,
      week: { limit: 10100, spent: 300, left: 9800, spentCredit: 200, cardLeft: 10000 } });
  });

  it('R21 свободные 1000 ограничивают безопасную трату при недельном остатке 3000', async () => {
    const store = await open({ weeklyOverrides: [{ from: day, to: '2026-12-06', amount: 3100 }],
      cardBalance: { ...captured, amount: 1000, at: saved } });
    vi.setSystemTime(new Date('2026-12-06T11:30:00.000Z'));
    const status = buildExchange(store.getState(), today()).status!;
    expect(status).toMatchObject({ lifeFree: 1000, week: { limit: 3100, spent: 100, left: 3000, cardLeft: 1000 } });
    expect((status.today as { canSpend: number }).canSpend).toBeLessThanOrEqual(1000);
  });

  it('R22 сохраняет отрицательный остаток бюджета, свободные деньги и нулевую дневную доступность отдельно', async () => {
    const store = await open({ weeklyOverrides: [{ from: day, to: '2026-12-06', amount: 200 }],
      cardBalance: { ...captured, amount: 1000, at: saved } });
    store.getState().addExpenses([purchase(200)]);
    const status = buildExchange(store.getState(), day).status;
    expect(status).toMatchObject({ lifeFree: 800, week: { limit: 200, spent: 300, left: -100 }, today: { canSpend: 0 } });
  });

  it('R23 переносит только 424,16 свободных рублей и прибавляет полный подтверждённый перевод 9000', async () => {
    const sunday = '2026-11-29';
    const at = `${sunday}T17:00:00.000Z`;
    const held: AccountOperation = { id: 'prepared-bill', type: 'transfer', purpose: 'prepare', status: 'confirmed',
      date: sunday, at: `${sunday}T15:00:00.000Z`, accountId: 'reserve', toAccountId: 'life', origin: 'manual', fundingSource: 'own',
      amount: 5000, shares: [{ key: 'test-bill', amount: 5000 }] };
    const store = await open({ expenses: [], weeklyOverrides: [{ from: day, to: '2026-12-06', amount: 9000 }],
      cardBalance: { amount: 6524.16, date: sunday, at, source: 'statement', kind: 'available',
        operationIds: [held.id], unmatchedOnCard: 1100 },
      reserveLog: [{ ...base.reserveLog[0], date: sunday, at, operationIds: [held.id] }],
      accountBook: { ...EMPTY_BOOK, paymentRouting: 'life', operations: [held] } });
    const s = store.getState;
    expect(ledger(s())).toMatchObject({ card: 6524.16, lifeAvailable: 424.16, heldOnCard: 5000, unassignedOnCard: 1100 });
    expect(s().confirmWeeklyTransfer(`wk:${day}`, 9000, day)).toBe(true);
    expect(s().confirmWeeklyTransfer(`wk:${day}`, 9000, day)).toBe(false);
    expect(ledger(s())).toMatchObject({ card: 15524.16, lifeAvailable: 9424.16, heldOnCard: 5000, unassignedOnCard: 1100, reserve: 19125.43 });
    expect(buildExchange(s(), day).status).toMatchObject({ week: { limit: 9424.16, spent: 0, left: 9424.16 } });
  });

  it('R24 позднее пополнение сохраняет остаток, перенесённый с воскресенья, даже после расхода понедельника', async () => {
    const sunday = '2026-11-29';
    const at = `${sunday}T17:00:00.000Z`;
    const store = await open({ expenses: [], weeklyOverrides: [{ from: day, to: '2026-12-06', amount: 9000 }],
      cardBalance: { amount: 424.16, date: sunday, at, source: 'statement', kind: 'available' },
      reserve: 8900, reserveLog: [{ ...base.reserveLog[0], amount: 8900, date: sunday, at }],
      accountBook: { ...EMPTY_BOOK, paymentRouting: 'life' } });
    const s = store.getState;
    const before = buildExchange(s(), day).status;
    expect(before).toMatchObject({ lifeFree: 424.16, week: { limit: 9000, left: 9000 }, ledger: { reserve: 8900 } });
    expect(s().confirmWeeklyTransfer(`wk:${day}`, 9000, day)).toBe(false);
    expect(buildExchange(s(), day).status).toEqual(before);
    s().addExpenses([purchase(100)]);
    vi.setSystemTime(new Date(later));
    s().setReserve(20000, 'Учебная банковская сверка');
    expect(s().confirmWeeklyTransfer(`wk:${day}`, 9000, day, true)).toBe(true);
    expect(s().confirmWeeklyTransfer(`wk:${day}`, 9000, day, true)).toBe(false);
    expect(buildExchange(s(), day).status).toMatchObject({ lifeFree: 9324.16, week: { limit: 9424.16, spent: 100, left: 9324.16 },
      ledger: { reserve: 11000 } });
  });

  it('R25 поздняя запись меняет только расчёт закрытой недели и оставляет исходное закрытие и банковский факт', async () => {
    const monday = '2026-11-23';
    const closure = { monday, limit: 1000, spent: 0, left: 1000, transferred: 0, at: '2026-11-29T18:00:00.000Z' };
    const store = await open({ expenses: [], closures: { [monday]: closure }, weeklyOverrides: [base.weeklyOverrides[0],
      { from: monday, to: '2026-11-29', amount: 1000 }], cardBalance: { ...captured, at: saved, operationIds: [], includedExpenseIds: [] } });
    const s = store.getState;
    const before = buildExchange(s(), day);
    s().addExpenses([{ ...purchase(50), date: '2026-11-27' }]);
    const after = buildExchange(s(), day);
    expect(after.history?.weekClosures[monday]).toEqual(closure);
    expect(after.weeks?.find(row => row.monday === monday)).toMatchObject({ spent: 50, left: 950 });
    expect(after.accountBook?.weekCorrections).toEqual([{ monday, at: saved, beforeMinor: 0, afterMinor: 5000 }]);
    expect(after.expenses?.at(-1)).toMatchObject({ date: '2026-11-27', createdAt: saved, amount: 50 });
    expect(after.status?.week).toEqual(before.status?.week);
    expect(after.status?.ledger).toEqual(before.status?.ledger);
    expect(after.baseRevision).not.toBe(before.baseRevision);
    expect((await loadStore()).getState().accountBook.weekCorrections).toEqual(after.accountBook?.weekCorrections);
  });

  it('R26 относит расходы на соседние московские недели и даты налогового года, сохраняя реальное время записи', async () => {
    const store = await open({ expenses: [], weeklyOverrides: [], cardBalance: { ...base.cardBalance, amount: 10000 } });
    for (const [at, economicDate] of [['2026-12-31T20:59:59.999Z', '2026-12-31'], ['2026-12-31T21:00:00.000Z', '2027-01-01'],
      ['2027-01-03T20:59:59.999Z', '2027-01-03'], ['2027-01-03T21:00:00.000Z', '2027-01-04']]) {
      vi.setSystemTime(new Date(at));
      store.getState().addExpenses([{ ...purchase(100), date: today() }]);
      expect(store.getState().expenses.at(-1)).toMatchObject({ date: economicDate, createdAt: at });
    }
    const sunday = buildExchange(store.getState(), '2027-01-03').status?.week;
    const monday = buildExchange(store.getState(), '2027-01-04').status?.week;
    expect(sunday).toMatchObject({ from: '2026-12-28', spent: 300 });
    expect(monday).toMatchObject({ from: '2027-01-04', spent: 100 });
  });

  it('R28 отклоняет неполную или повреждённую резервную копию без изменения базы', async () => {
    const store = await open({ cardBalance: captured });
    const originalRevision = exchangeRevision(store.getState());
    const originalStorage = [...storage.entries()];
    const before = buildExchange(store.getState(), day).status;
    expect(store.getState().importData({ app: 'kurs', debts: [], expenses: [] })).toBe(false);
    expect(store.getState().importData({ app: 'kurs', version: 1, debts: [], expenses: [] })).toBe(false);
    const source = JSON.parse(store.getState().exportData());
    expect(store.getState().importData({ ...source, accountBook: { operations: 'не массив' } })).toBe(false);
    expect(store.getState().importData({ ...source, plan: {}, reserve: 999 })).toBe(false);
    const { checkups: _missingCheckups, ...truncated } = source;
    expect(store.getState().importData(truncated)).toBe(false);
    expect(store.getState().importData({ ...source, checkups: null })).toBe(false);
    expect(store.getState().importData({ ...source, reserveLog: [{ id: 'broken', date: day,
      amount: 222, abs: true, note: 'Учебный снимок', snapshotAmount: 'corrupt' }] })).toBe(false);
    expect(exchangeRevision(store.getState())).toBe(originalRevision);
    expect([...storage.entries()]).toEqual(originalStorage);
    expect(buildExchange((await loadStore()).getState(), day).status).toEqual(before);
  });

  it('R30 проводит сто последовательных расходов по одной копейке без накопления округления', async () => {
    const store = await open({ cardBalance: { ...captured, at: saved } });
    for (let i = 0; i < 100; i++) {
      vi.setSystemTime(new Date(Date.parse(later) + i));
      store.getState().addExpenses([purchase(0.01)]);
    }
    expectSnapshot(store.getState(), 999900, 10100);
    expect(store.getState().accountBook.operations).toHaveLength(101);
    expectSnapshot((await loadStore()).getState(), 999900, 10100);
  });

  it('R31 не списывает повторно удержание из доступного остатка или при превращении удержания в покупку', async () => {
    const hold: AccountOperation = { id: 'hold-a', date: day, at: day + 'T08:00:00.000Z', status: 'confirmed',
      accountId: 'life', origin: 'bank', fundingSource: 'own', type: 'expense', amount: 100, authorization: true };
    const store = await open({ cardBalance: null, expenses: [], accountBook: { ...EMPTY_BOOK, operations: [hold] } });
    const s = store.getState();
    const posted = { amount: 10000, date: day, at: saved, source: 'statement' as const, kind: 'posted' as const, operationIds: [hold.id] };
    const available = { ...posted, amount: 9900, kind: 'available' as const };
    expect(ledger({ ...s, cardBalance: posted })).toMatchObject({ card: 9900, cardPosted: 10000 });
    expect(ledger({ ...s, cardBalance: available })).toMatchObject({ card: 9900, cardPosted: null });
    const after = { ...hold, at: later, authorization: undefined };
    const accountBook = { ...s.accountBook, operations: appendOperations(s.accountBook.operations, [after, after]) };
    expect(accountBook.operations).toHaveLength(1);
    expect(ledger({ ...s, accountBook, cardBalance: available })).toMatchObject({ card: 9900 });
  });

  it('R31 при расчёте после включённого удержания направляет на сверку разницу 20 рублей и проводит только её', async () => {
    const hold: AccountOperation = { id: 'hold-adjust', date: day, at: `${day}T08:00:00.000Z`, status: 'confirmed',
      accountId: 'life', origin: 'bank', fundingSource: 'own', type: 'expense', amount: 100, authorization: true };
    const settlement: AccountOperation = { ...hold, amount: 120, at: undefined, authorization: undefined };
    const operations = appendOperations([hold], [settlement, settlement]);
    const store = await open({ cardBalance: { ...captured, amount: 9900, operationIds: [hold.id], includedExpenseIds: [] },
      expenses: [], accountBook: { ...EMPTY_BOOK, operations } });
    const before = ledger(store.getState());
    expect(before.card).toBe(9900);
    const issue = before.reconciliation.find(row => row.kind === 'snapshot_order' && row.operationId === hold.id);
    expect(issue).toMatchObject({ amount: 120, effect: -20, snapshotId: expect.any(String) });
    expect(store.getState().resolveSnapshotOrder('life', issue!.snapshotId!, hold.id, 'after')).toBe(true);
    expect(ledger(store.getState())).toMatchObject({ card: 9880, reconciliation: [] });
    expect(ledger((await loadStore()).getState())).toMatchObject({ card: 9880, reconciliation: [] });
  });

  it('R35 раздельно диагностирует неизвестный счёт расхода, маршрут будущего платежа и нераспределённое тело долга', async () => {
    const debt: Debt = { id: 'test-loan', name: 'Учебный долг', short: 'Долг', balance: 2000, startBalance: 2000,
      rate: 0, dueDay: 1, rule: { type: 'fixed', amount: 200 }, kind: 'card', frozen: true, order: 1, closed: false };
    const expense = { ...oldPurchase, id: 'unrouted-expense', bankRoutePending: true, budgetScope: 'unknown', origin: undefined } as const;
    const paid: AccountOperation = { id: 'unallocated-payment', type: 'debt_payment', debtId: debt.id, date: day, at: later,
      status: 'confirmed', accountId: 'reserve', origin: 'bank', fundingSource: 'own', amount: 500 };
    const bill: CalEvent = { key: 'test-unassigned', title: 'Учебный платёж без счёта', date: '2026-12-01', kind: 'payment',
      dateMode: 'exact', amount: 300 };
    const store = await open({ debts: [debt], expenses: [expense], oneOff: [bill], accountBook: { ...EMPTY_BOOK, operations: [paid] },
      cardBalance: { ...captured, at: saved, operationIds: [], includedExpenseIds: [] } });
    const s = store.getState();
    const led = ledger(s);
    const cov = coverage(coverageInput(s, led), day, 'cautious', bill.date);
    expect(led).toMatchObject({ card: 10000, reserve: 27625.43, debtBalances: { [debt.id]: { estimated: 2000, unknownPrincipal: 500 } } });
    expect(led.reconciliation).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'unknown_route', operationId: `expense:${expense.id}`, amount: 100 }),
    ]));
    const funding = cov.paymentFunding?.find(row => row.key === bill.key);
    expect(funding?.accountId).toBeUndefined();
    expect(funding?.shortfall).toBeNull();
  });

  it('R27 отказ записи не публикует незаписанный расход и позволяет восстановить последнее состояние', async () => {
    const store = await open({ cardBalance: { ...captured, at: saved } });
    vi.setSystemTime(new Date(later));
    const published: string[][] = [];
    const unsubscribe = store.subscribe(next => published.push(next.expenses.map(row => row.id)));
    try {
      failWrite = true;
      try { store.getState().addExpenses([purchase(95)]); } catch { /* Ошибка может передаваться вызывающему коду. */ }
      expect(published.every(ids => ids.length === 1)).toBe(true);
      expectSnapshot(store.getState(), 1000000, 10000);
    } finally {
      failWrite = false;
      unsubscribe();
    }
    expectSnapshot((await loadStore()).getState(), 1000000, 10000);
  });

  it('R36 не перезаписывает свежие записи устаревшим снимком и сохраняет каждую операцию после новой сверки', async () => {
    const store = await open({ cardBalance: { ...captured, at: saved } });
    const revision = exchangeRevision(store.getState());
    const stale: ExchangeFile = { app: 'kurs-exchange', version: 2, protocolVersion: '2.9', from: 'chat', date: day,
      exportId: `${day}-${revision}`, baseRevision: revision, patchId: 'stale-balance-test',
      bankCorrection: [{ key: 'life', oldValue: 10000, newValue: 10000, date: day, revision, availableSnapshot: true,
        includedOperationIds: ['expense:included-purchase'], source: 'Учебная выписка', reason: 'Сверка до покупок' }] };
    vi.setSystemTime(new Date(later));
    store.getState().addExpenses([purchase(100)]);
    const id = store.getState().expenses[1].id;
    store.getState().updateExpense(id, { amount: 140 });
    store.getState().addExpenses([purchase(40)]);
    expect(prepareExchange(stale, store.getState(), day).errors).not.toEqual([]);
    expectSnapshot(store.getState(), 982000, 28000);
    store.getState().setCardBalance({ amount: 9820, date: day, source: 'manual' });
    store.getState().addExpenses([purchase(10)]);
    expectSnapshot(store.getState(), 981000, 29000);
    expect(store.getState().expenses.map(row => row.amount)).toEqual([100, 140, 40, 10]);
    expectSnapshot((await loadStore()).getState(), 981000, 29000);
  });
});
