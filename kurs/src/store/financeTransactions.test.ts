import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { today } from '../domain/dates';
import { ledger } from '../domain/ledger';
import { FINANCE_KEY } from './financeStorage';

const records = new Map<string, string>();
let outOfSpace = false;
vi.stubGlobal('window', { localStorage: {
  getItem: (key: string) => records.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (outOfSpace) throw new DOMException('Demo quota', 'QuotaExceededError');
    records.set(key, value);
  },
  removeItem: (key: string) => records.delete(key),
} });

const purchase = (amount: number) => ({ date: today(), amount, category: 'groceries' as const, source: 'life' as const, origin: 'manual' as const });
const settledYesterday = { amount: 1000, date: '2027-02-07', source: 'manual' as const };

async function open() {
  vi.resetModules();
  return import('./store');
}

describe('R27/R36: одна транзакция для журнала и интерфейса', () => {
  beforeEach(() => {
    records.clear();
    outOfSpace = false;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-02-08T12:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('при сбое записи не публикует проект расхода и не повреждает сохранённую версию', async () => {
    const { useStore, openFinanceProfile } = await open();
    useStore.getState().startEmpty();
    useStore.getState().setCardBalance(settledYesterday);
    const saved = records.get(FINANCE_KEY);
    const before = useStore.getState();
    const listener = vi.fn();
    const unsubscribe = useStore.subscribe(listener);
    try {
      outOfSpace = true;
      expect(() => useStore.getState().addExpenses([purchase(25)])).toThrow();
      expect(listener).not.toHaveBeenCalled();
      expect(useStore.getState()).toBe(before);
      expect(records.get(FINANCE_KEY)).toBe(saved);
      outOfSpace = false;
      await openFinanceProfile(false);
      useStore.getState().addExpenses([purchase(25)]);
      expect(ledger(useStore.getState()).card).toBe(975);
      const recovered = (await open()).useStore;
      expect(recovered.getState().expenses.map(row => row.amount)).toEqual([25]);
      expect(ledger(recovered.getState()).card).toBe(975);
    } finally { unsubscribe(); }
  });

  it('отклоняет команду устаревшего окна без ложного успеха, повтор после чтения сохраняет обе операции', async () => {
    const { useStore: first, openFinanceProfile: refresh } = await open();
    first.getState().startEmpty();
    first.getState().setCardBalance(settledYesterday);
    const { useStore: second } = await open();
    second.getState().addExpenses([purchase(35)]);
    expect(() => first.getState().addExpenses([purchase(25)])).toThrow();
    expect(first.getState().expenses).toEqual([]);
    await refresh(false);
    first.getState().addExpenses([purchase(25)]);
    const reopened = (await open()).useStore;
    expect(reopened.getState().expenses.map(row => row.amount)).toEqual([35, 25]);
    expect(ledger(reopened.getState()).card).toBe(940);
  });

  it('публикует подтверждённое состояние, когда оно уже прочитывается из архива', async () => {
    const { useStore } = await open();
    useStore.getState().startEmpty();
    const old = records.get(FINANCE_KEY);
    const snapshots: (string | undefined)[] = [];
    const unsubscribe = useStore.subscribe(() => snapshots.push(records.get(FINANCE_KEY)));
    try { useStore.getState().addExpenses([purchase(25)]); }
    finally { unsubscribe(); }
    expect(snapshots).toEqual([records.get(FINANCE_KEY)]);
    expect(snapshots[0]).not.toBe(old);
  });

  it('отмена траты сохраняет аудит и не перезаписывает следующую покупку', async () => {
    const { useStore } = await open();
    const { withUndo, useUi } = await import('./ui');
    useStore.getState().startEmpty();
    useStore.getState().setCardBalance(settledYesterday);
    await withUndo('Записано', state => state.addExpenses([purchase(25)]));
    const written = useStore.getState().expenses[0];
    await useUi.getState().undo?.();
    expect(useStore.getState().expenses).toEqual([]);
    expect(useStore.getState().accountBook.expenseChanges?.at(-1)?.before).toEqual(written);
    await withUndo('Записано', state => state.addExpenses([purchase(45)]));
    const undo = useUi.getState().undo;
    useStore.getState().addExpenses([purchase(65)]);
    await undo?.();
    expect(useStore.getState().expenses.map(row => row.amount)).toEqual([45, 65]);
    expect(ledger(useStore.getState()).card).toBe(890);
  });
});
