import { useCoverage } from '../components/Coverage';
// Траты за сегодня: окно по нажатию на кольцо дня и тело карточки «Сегодня» на «Неделе».
// Сверху — сколько потрачено из лимита, ниже — покупки дня по всем источникам.
import { Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { Hold } from '../components/Hold';
import { AnimatePresence, motion } from 'motion/react';
import { spring, SwipeRow } from '../components/motion';
import { useMemo } from 'react';
import { ExpenseRow } from '../components/rows';
import { Money, PrimaryButton, Sheet } from '../components/ui';
import { dayMonth, plural, weekdayFull } from '../domain/dates';
import { dayBudget, explainDailySpending, type DayBudget } from '../domain/summary';
import type { Expense } from '../domain/types';
import { useStore } from '../store/store';
import { toast, useBudgetExpenses, useBudgetOverrides, useToday, useUi, writeFinance } from '../store/ui';
import { useLedger } from './Checkup';
import { horizonUnverified } from '../domain/financialView';
import { positionBeforeIncome } from '../domain/coverage';
import { CATEGORY } from '../domain/plan';

export function useTodaySpends() {
  const now = useToday();
  const expenses = useBudgetExpenses();
  const debts = useStore(s => s.debts);
  const overrides = useBudgetOverrides();
  return useMemo(() => {
    const list = expenses.filter(e => e.date === now).reverse();
    return { now, budget: dayBudget(expenses, debts, overrides, now), counted: list };
  }, [expenses, debts, overrides, now]);
}

/** Что значит сегодняшняя цифра — одной фразой */
export function dayNote(b: DayBudget): { text: string; over: boolean } {
  const n = (x: number) => Math.round(x).toLocaleString('ru-RU');
  const r = (x: number) => `${n(x)} ₽`;
  if (b.mode === 'week') {
    // лимит недели исчерпан: что ушло сегодня и откуда, итог недели — одним перерасходом, без дневного «минуса»
    const split = b.spentCredit > 0 ? `: с карты ${n(b.spentLife)}, с кредитки ${n(b.spentCredit)}` : '';
    const spent = b.spentToday > 0 ? `Потрачено сегодня ${r(b.spentToday)}${split}. ` : '';
    const over = b.weekLeft < 0 ? `, перерасход ${r(-b.weekLeft)}` : '';
    return { text: `${spent}Лимит недели исчерпан${over}. ${b.nextWeek ? 'Сегодня тратить больше нельзя, с понедельника новая неделя.' : 'До воскресенья тратить нельзя.'}`, over: true };
  }
  if (b.mode === 'day' && b.nextWeek) return { text: `Сегодня сверх нормы ${r(b.overDay)}. С понедельника новая неделя: ${r(b.tomorrow)} в день.`, over: true };
  if (b.mode === 'day') return { text: `Сегодня сверх нормы ${r(b.overDay)}, поэтому с завтра лимит ${r(b.tomorrow)} в день.`, over: true };
  return {
    text: `Осталось ${r(b.left)}. Лимит дня — остаток недели на утро (${r(b.morning)}), разделённый на ${b.daysLeft} ${plural(b.daysLeft, 'день', 'дня', 'дней')} до воскресенья.`,
    over: false,
  };
}

export function TodayDetails({ summary }: { summary?: boolean }) {
  // в листе строки свайпаются (фон листа под ними сплошной), в карточке стопки — просто нажимаются
  const { now, budget: b, counted } = useTodaySpends();
  const set = useUi(s => s.set);
  const { lifeAvailable } = useLedger();
  const { input } = useCoverage('cautious');
  const provisional = horizonUnverified(input);
  const { available: liquidityCap, shortage, accountRisk, limitingStep } = positionBeforeIncome(input, now);
  const routeGap = accountRisk?.reason === 'insufficient' && accountRisk.amount != null
    ? { ...accountRisk, amount: accountRisk.amount } : null;
  const gap = routeGap && (!shortage || routeGap.date < shortage.date) ? routeGap : shortage;
  const money = (amount: number) => `${amount.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
  const limitText = gap
    ? `${dayMonth(gap.date)} · ${gap.title}. Не хватает ${money(gap.amount)}${gap === routeGap ? ' на счёте списания' : ''}.`
    : limitingStep ? `${dayMonth(limitingStep.date)} · ${limitingStep.title}. С учётом этого расхода доступно ${money(liquidityCap ?? 0)}.`
      : 'Доступная сумма ограничена текущим остатком.';
  const explanation = explainDailySpending(b, lifeAvailable, liquidityCap);
  const note = provisional
    ? { text: 'Показан остаток по дневному бюджету. Доступность денег с учётом платежей требует банковской сверки.', over: false }
    : lifeAvailable == null && b.mode === 'ok'
    ? { text: 'Для суммы, доступной сегодня, нужен остаток карты по банку.', over: false }
    : liquidityCap != null && lifeAvailable != null && liquidityCap < b.canSpend && liquidityCap <= lifeAvailable && b.mode === 'ok'
      ? { text: limitText, over: false }
    : lifeAvailable != null && b.mode === 'ok' && lifeAvailable < b.canSpend
    ? { text: `На неделю на карте свободно ${lifeAvailable.toLocaleString('ru-RU')} ₽.`, over: false }
    : dayNote(b);
  const edit = (e: Expense) => set({ today: false, add: { edit: e } });
  const remove = async (e: Expense) => {
    if (!await writeFinance('removeExpense', e.id)) return;
    toast(useStore.getState().expenses.some(row => row.id === e.id) ? 'Удаление требует сверки' : `Удалено: ${e.note || CATEGORY[e.category].short}`);
  };
  const share = b.day > 0 ? Math.min(1, b.spentToday / b.day) : b.spentToday > 0 ? 1 : 0;
  return (
    <div>
      {summary ? (
        <div className="mx-4 rounded-2xl bg-surface-2 p-3.5">
          <div className="flex items-baseline justify-between gap-3">
            <Money value={b.spentToday} kopecks className={`figure text-[24px] leading-none ${note.over ? 'text-neg' : ''}`} />
            <span className="text-[13px] text-muted">из <Money value={b.day} /> на день</span>
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-line">
            <div className={`h-full rounded-full ${note.over ? 'bg-gradient-to-r from-warn to-neg' : 'bg-sea'}`} style={{ width: `${share * 100}%` }} />
          </div>
          <p className={`mt-2.5 text-[13px] leading-snug ${note.over ? 'text-neg' : 'text-muted'}`}>{note.text}</p>
        </div>
      ) : (
        <p className={`px-4 text-[13px] leading-snug ${note.over ? 'text-neg' : 'text-muted'}`}>{note.text}</p>
      )}
      <details className="card mx-4 my-2 p-3 text-[13px]">
        <summary className="min-h-8 font-medium">Как рассчитано</summary>
        <dl className="space-y-1">
          <div className="flex justify-between gap-2"><dt>{provisional ? 'Остаток по бюджету' : 'Можно сегодня'}</dt><dd><Money value={provisional ? b.canSpend : explanation.value / 100} kopecks /></dd></div>
          <div className="flex justify-between gap-2"><dt>Норма на день</dt><dd><Money value={b.day} kopecks /></dd></div>
          <div className="flex justify-between gap-2"><dt>Потрачено сегодня</dt><dd><Money value={b.spentToday} kopecks /></dd></div>
          <div className="flex justify-between gap-2"><dt>Остаток недели</dt><dd><Money value={b.weekLeft} kopecks /></dd></div>
          <div className="flex justify-between gap-2"><dt>Свободно на карте</dt><dd>{lifeAvailable == null ? 'Нужна сверка' : <Money value={lifeAvailable} kopecks />}</dd></div>
          {liquidityCap != null && <div className="flex justify-between gap-2"><dt>Доступно с учётом платежей</dt><dd><Money value={liquidityCap} kopecks /></dd></div>}
        </dl>
      </details>
      {counted.length > 0 && !summary && <div className="divide-hair mt-1">{counted.map(e => <ExpenseRow key={e.id} e={e} onClick={() => edit(e)} />)}</div>}
      {counted.length > 0 && summary
        ? (
          <div className="divide-hair mt-1">
            <AnimatePresence initial={false}>
              {counted.map((e, i) => (
                <motion.div key={e.id} layout layoutDependency={i} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={spring}>
                  <Hold preview={<div className="pointer-events-none"><ExpenseRow e={e} /></div>} actions={[
                    { label: 'Изменить', icon: <Pencil size={17} />, onSelect: () => edit(e) },
                    { label: 'Повторить ещё раз', icon: <Copy size={17} />, onSelect: async () => {
                      if (await writeFinance('addExpenses', [{ date: e.date, amount: e.amount, category: e.category, note: e.note, source: e.source, origin: 'manual', creditCard: e.creditCard, accountId: e.accountId }])) toast('Записано ещё раз');
                    } },
                    { label: 'Удалить', icon: <Trash2 size={17} />, danger: true, onSelect: () => remove(e) },
                  ]}>
                    <SwipeRow rowClass="bg-bg" right={[
                      { label: 'Изменить', icon: <Pencil size={16} />, tone: 'sea', onAction: () => edit(e) },
                      { label: 'Удалить', icon: <Trash2 size={16} />, tone: 'neg', onAction: () => remove(e) },
                    ]}>
                      <ExpenseRow e={e} onClick={() => edit(e)} />
                    </SwipeRow>
                  </Hold>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        )
        : counted.length === 0 && <p className="px-4 pt-3 text-[14px] text-muted">Сегодня трат пока нет. Нажмите «+» внизу.</p>}

    </div>
  );
}

export function TodaySheet() {
  const open = useUi(s => s.today);
  const set = useUi(s => s.set);
  const now = useToday();
  return (
    <Sheet compact open={open} onClose={() => set({ today: false })} title={`${weekdayFull(now).replace(/^./, c => c.toUpperCase())}, ${dayMonth(now)}`} subtitle="траты сегодня"
      footer={<PrimaryButton tone="ink" onClick={() => set({ today: false, add: {} })}><Plus size={19} strokeWidth={2} /> Записать трату</PrimaryButton>}>
      <div className="-mx-4"><TodayDetails summary /></div>
    </Sheet>
  );
}
