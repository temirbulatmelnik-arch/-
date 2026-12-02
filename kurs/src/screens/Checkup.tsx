// Воскресная сверка с банком: остатки на карте, в резерве и долги на кредитках против учёта приложения.
// Кредитки — все открытые: первой кредитка моста, под ней остальные. «Долг» — вся задолженность из банка (с процентами
// на сегодня), её и сравниваем с учётом; «Доступно» — баланс карты (бывает меньше нуля): по нему и лимиту видно, сколько
// в долге процентов, ещё не списанных банком, и не устарел ли лимит. «Без изменений» — долг как по учёту, без ввода.
// Расхождения — словами, с кнопкой «внести трату»; затем сколько перевести между картой и резервом и «Перевёл».
// Показывается сама в воскресенье после 20:00 при входе в приложение, пока сверка недели не сохранена.
import { Check } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { motion } from 'motion/react';
import { AmountInput, Money, PrimaryButton, SecondaryButton, Sheet } from '../components/ui';
import { addDays, ddmm, today, weekStart } from '../domain/dates';
import { DEFAULT_PREPARATION_TIME, moscowClock } from '../domain/funds';
import { checkupPlan, ledger, MATCH, weekLeftover, type CardLedger, type Ledger } from '../domain/ledger';
import { num, parseAmount, round } from '../domain/money';
import type { Debt } from '../domain/types';
import { weekReport } from '../domain/weekly';
import { useStore } from '../store/store';
import { salute } from '../store/events';
import { commitFinance, toast, useCal, useMoscowClock, useUi, writeFinance } from '../store/ui';
import { exchangeRevision } from '../domain/exchange';

/** учёт по счетам: что должно быть в банке сейчас */
export function useLedger(): Ledger {
  const { date: now } = useMoscowClock();
  const cal = useCal();
  const [checkups, cardBalance, reserve, reserveLog, expenses] = useStore(useShallow(s =>
    [s.checkups, s.cardBalance, s.reserve, s.reserveLog, s.expenses] as const));
  return useMemo(() => ledger({ ...cal, marks: cal.marks ?? {}, bridge: cal.bridge ?? null,
    checkups, cardBalance, reserve, reserveLog, expenses, now }), [cal, checkups, cardBalance, reserve, reserveLog, expenses, now]);
}

let snoozed = 0;

/** В воскресенье с 20:00 при входе в приложение — сверка недели, если её ещё не было */
export function useSundayCheckup() {
  useEffect(() => {
    let timer = 0;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      const clock = moscowClock();
      const s = useStore.getState();
      const monday = weekStart(clock.date);
      if (clock.date !== addDays(monday, 6) || clock.time < DEFAULT_PREPARATION_TIME || Date.now() - snoozed < 3_600_000) return;
      if (!s.ready || s.checkups.some(c => c.monday === monday)) return;
      // файл обмена с сайта открывается первым — сверка после него
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const ui = useUi.getState();
        if (!ui.inbox && !ui.sync && !ui.checkup && !ui.add && !ui.event) ui.set({ checkup: monday });
      }, 1600);
    };
    check();
    const interval = window.setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    // закрыли окно обмена — теперь можно и сверку
    const unsub = useUi.subscribe((st, prev) => { if ((prev.sync && !st.sync) || (prev.inbox && !st.inbox)) check(); });
    return () => { document.removeEventListener('visibilitychange', check); window.clearTimeout(timer); window.clearInterval(interval); unsub(); };
  }, []);
}

export function CheckupSheet() {
  const monday = useUi(s => s.checkup);
  const set = useUi(s => s.set);
  const close = () => { snoozed = Date.now(); set({ checkup: null }); };
  return (
    <Sheet open={!!monday} onClose={close} title="Сверка с банком" subtitle={monday ? `Неделя ${ddmm(monday)}–${ddmm(addDays(monday, 6))}` : undefined}>
      {monday && <Body key={monday} monday={monday} />}
    </Sheet>
  );
}

function Body({ monday }: { monday: string }) {
  const [snapshotRevision] = useState(() => exchangeRevision(useStore.getState()));
  const [expenses, debts, overrides, bridge, marks, closures, checkups] = useStore(useShallow(s =>
    [s.expenses, s.debts, s.weeklyOverrides, s.bridge, s.marks, s.closures, s.checkups] as const));
  const set = useUi(s => s.set);
  const led = useLedger();
  const [card, setCard] = useState('');
  const [reserve, setReserve] = useState('');
  // кредитки: что вписано, в каком поле (долг или доступно) и отмечено ли «без изменений»
  const [entries, setEntries] = useState<Record<string, CardEntry>>({});
  const entryOf = (id: string) => entries[id] ?? NO_ENTRY;
  const patchEntry = (id: string, p: Partial<CardEntry>) => setEntries(e => ({ ...e, [id]: { ...(e[id] ?? NO_ENTRY), ...p } }));

  const cardV = parseAmount(card);
  const reserveV = parseAmount(reserve);
  const bridgeCard = led.cards.find(c => c.bridge);
  const otherCards = led.cards.filter(c => !c.bridge);

  const balance = cardV ?? led.card;
  const unmatched = cardV != null && led.card != null ? Math.max(0, round(cardV - led.card)) : 0;
  const leftover = balance == null ? weekLeftover(expenses, debts, overrides, bridge, monday) :
    Math.max(0, balance - led.incomeOnCard - led.heldOnCard - led.unassignedOnCard - unmatched);
  const plan = useMemo(() => {
    const choice = checkupPlan({ expenses, debts, overrides, bridge, marks, monday, leftover, incomeOnCard: 0 });
    return choice;
  }, [expenses, debts, overrides, bridge, marks, monday, leftover]);
  const [sent, setSent] = useState('');
  useEffect(() => setSent(String(Math.abs(plan.net))), [plan.net]);
  const sentV = parseAmount(sent) ?? 0;

  const dCard = cardV != null && led.card != null ? round(cardV - led.card) : null;
  const dReserve = reserveV != null ? round(reserveV - led.reserve) : null;
  const mirror = dCard != null && dReserve != null && Math.abs(dCard) > MATCH && Math.abs(dCard + dReserve) <= MATCH;
  const ready = cardV != null && reserveV != null && led.cards.every(c => debtOf(c, entryOf(c.debt.id)) != null);

  // шаги: карта, резерв, каждая кредитка, итог с переводом
  const [step, setStep] = useState(0);
  const last = 2 + led.cards.length;
  const filled = (k: number) => (k === 0 ? cardV != null : k === 1 ? reserveV != null : debtOf(led.cards[k - 2], entryOf(led.cards[k - 2].debt.id)) != null);
  // траты с карты за три дня: банк проводит операции до трёх суток, остаток может их ещё не учитывать
  const recent3 = useMemo(() => expenses.filter(e => e.source === 'life' && e.date >= addDays(today(), -3)).reduce((t, e) => t + e.amount, 0), [expenses]);

  const addSpend = (amount: number, source: 'life' | 'credit', creditCard?: string) =>
    set({ add: { amount: Math.round(amount * 100) / 100, source, date: addDays(monday, 6) > today() ? today() : addDays(monday, 6), creditCard: source === 'credit' ? creditCard : undefined } });

  const save = async (transfer: boolean) => {
    if (!ready) return;
    const topUp = transfer && plan.topUp > 0 ? sentV : 0;
    if (topUp > reserveV!) { toast('В резерве недостаточно денег'); return; }
    const toReserve = 0; // Доход переводится отдельно и подтверждается своей банковской операцией.
    const r = weekReport(expenses, debts, overrides, monday, bridge);
    if (topUp && round(topUp) !== plan.topUp) { toast('Укажите рассчитанное пополнение. Если фактическая сумма отличается, сначала сверяйте остатки без перевода.'); return; }
    const previous = useStore.getState().checkups.at(-1)?.id;
    const saved = await commitFinance(state => {
      if (exchangeRevision(state) !== snapshotRevision) return false;
      state.checkup({
        monday,
        expected: { card: led.card, reserve: round(led.reserve), credit: bridgeCard ? bridgeCard.expected : null },
        actual: { card: cardV!, reserve: reserveV!, credit: bridgeCard ? debtOf(bridgeCard, entryOf(bridgeCard.debt.id)) : null },
        topUp, toReserve, creditCard: bridgeCard?.debt.id,
        ...(otherCards.length ? { cards: otherCards.map(c => ({ id: c.debt.id, expected: c.expected, actual: debtOf(c, entryOf(c.debt.id))! })) } : {}),
      }, transfer ? { monday, limit: r.limit, spent: r.spent, left: r.left, transferred: 0 } : null);
      return true;
    });
    if (!saved) return;
    if (!saved.value) { toast('Данные изменились. Откройте сверку заново и проверьте остатки'); return; }
    if (useStore.getState().checkups.at(-1)?.id === previous) { toast('Проверьте суммы и остатки по выписке'); return; }
    toast(transfer ? (closures[monday] ? 'Сверка сохранена' : 'Сверка сохранена, неделя закрыта') : 'Остатки сохранены, перевод — позже');
    // неделя закрыта в плюс — маленький салют
    if (transfer && r.left >= 0) window.setTimeout(() => salute('small'), 300);
    set({ checkup: null });
  };

  return (
    <div className="space-y-4 pt-1">
      {/* сверка по шагам: один вопрос на экран, после ответа сразу видно — сошлось или нет */}
      <div className="flex items-center gap-1.5" aria-label={`Шаг ${step + 1} из ${last + 1}`}>
        {Array.from({ length: last + 1 }, (_, k) => (
          <button key={k} type="button" aria-label={`Шаг ${k + 1}`} onClick={() => setStep(k)}
            className={`h-1.5 flex-1 rounded-full transition-colors duration-300 ${k < step ? 'bg-pos' : k === step ? 'bg-sea' : 'bg-line'}`} />
        ))}
      </div>
      <motion.div key={step} initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} transition={{ type: 'spring', bounce: 0, duration: 0.3 }} className="space-y-4">
      {step === 0 && (
        <>
          <p className="text-[13.5px] leading-snug text-muted">Откройте банк. Сколько сейчас на карте — до перевода?</p>
      <Account label="На карте ВТБ" hint="свои: мастер-счёт, карта жизни" dot="var(--own)" value={card} onChange={setCard}>
        {cardV != null && (led.card == null
          ? <Note>Первая сверка: с этой суммы начнётся учёт карты.</Note>
          : <Verdict d={dCard!} expected={led.card}
              less={x => <>Меньше, чем по учёту, на <Money value={x} />. Похоже, не все траты внесены.{' '}
                <button type="button" onClick={() => addSpend(x, 'life')} className="font-medium text-sea">Добавить трату {num(x)} ₽</button></>}
              more={x => (x <= recent3 + MATCH
                ? <>Больше, чем по учёту, на <Money value={x} />. Похоже, банк ещё не списал недавние траты (за три дня записано <Money value={recent3} />) — так бывает до трёх суток, добавлять ничего не нужно.</>
                : <>Больше, чем по учёту, на <Money value={x} />: пришло, но не отмечено (возврат, перевод или доход).</>)} />)}
      </Account>

        </>
      )}
      {step === 1 && (
        <>
          <p className="text-[13.5px] leading-snug text-muted">Сколько на накопительном счёте?</p>
      <Account label="В резерве" hint="накопительный счёт" dot="var(--rsv)" value={reserve} onChange={setReserve}>
        {reserveV != null && <Verdict d={dReserve!} expected={led.reserve}
          less={x => <>Меньше, чем по учёту, на <Money value={x} />: платёж или трата из резерва не отмечены.</>}
          more={x => <>Больше, чем по учёту, на <Money value={x} />: проценты или поступление, которое не отмечено.</>} />}
      </Account>

        </>
      )}
      {led.cards.map((c, i) => step === 2 + i && (
        <div key={c.debt.id} className="space-y-3">
          <div className="space-y-1 px-1">
          <div className="text-[15px] font-medium"><span className="mr-2 inline-block size-2.5 rounded-[3px]" style={{ background: 'var(--loan-hatch)' }} />Кредитки — в долг</div>
          <details className="text-[12.5px] leading-snug text-muted">
            <summary className="cursor-pointer list-none font-medium text-sea [&::-webkit-details-marker]:hidden">Что вписывать</summary>
            <p className="mt-1">«Долг» — вся задолженность из приложения банка, с процентами на сегодня. «Доступно» — баланс карты, он бывает меньше нуля: для минуса — кнопка «−». Проценты приложение считает по дням, как банк.</p>
          </details>
          </div>
          <CardAccount c={c} entry={entryOf(c.debt.id)} onEntry={p => patchEntry(c.debt.id, p)} onAddSpend={x => addSpend(x, 'credit', c.debt.id)} />
        </div>
      ))}
      {step === last && (
        <>
          {!ready && <Note>Заполнены не все шаги — вернитесь к пропущенным, и приложение скажет, сколько перевести.</Note>}
      {mirror && <Note>Карта и резерв разошлись на одну сумму в разные стороны: похоже, <Money value={Math.abs(dCard!)} /> уже переведены между ними. Это не ошибка, сверка запомнит остатки из банка.</Note>}

      {ready && (
        <section className="deep-card space-y-3 px-5 py-5">
          <div className="text-[13px] text-card-muted">Перевод на следующую неделю</div>
          <div className="figure text-[26px] leading-tight">
            {plan.net > 0 ? <>Из резерва на карту <Money value={plan.net} /></> : plan.net < 0 ? <>С карты в резерв <Money value={-plan.net} /></> : 'Переводить ничего не нужно'}
          </div>
          <div className="space-y-1.5 text-[13px] leading-snug text-card-muted">
            {plan.toppedBefore > 0
              ? <div>Пополнение на неделю уже отмечено: <Money value={plan.toppedBefore} className="text-card" />. Второй раз не списываю.</div>
              : <div>Лимит следующей недели <Money value={plan.nextLimit} className="text-card" /> · свободно <Money value={leftover} kopecks />.</div>}
            {unmatched > 0 && <div className="text-warn"><Money value={unmatched} kopecks /> на карте требуют уточнения по выписке.</div>}
            {plan.topUp > reserveV! && <div className="text-warn">В резерве не хватает <Money value={plan.topUp - reserveV!} kopecks />.</div>}
            {led.incomeOnCard > 0 && <div>Доход <Money value={led.incomeOnCard} kopecks /> можно отдельно перевести в резерв с главного экрана.</div>}
          </div>
          {plan.net !== 0 && (
            <div>
              <div className="mb-1.5 text-[12px] text-card-muted">Перевели другую сумму — поправьте</div>
              <AmountInput value={sent} onChange={setSent} size="md" />
            </div>
          )}
          <PrimaryButton onClick={() => save(true)} disabled={sentV > reserveV!}>{plan.net === 0 ? 'Сохранить и закрыть неделю' : 'Перевёл'}</PrimaryButton>
          <button type="button" onClick={() => save(false)} className="w-full py-1 text-[13px] text-card-muted">Сохранить остатки, перевести позже</button>
        </section>
      )}

      {checkups.length > 0 && (
        <section>
          <div className="mb-2 px-1 text-[13px] text-muted">Прошлые сверки</div>
          <div className="card divide-hair overflow-hidden">
            {[...checkups].reverse().slice(0, 4).map(c => (
              <div key={c.id} className="px-4 py-3 text-[12.5px] leading-snug">
                <div className="flex justify-between text-[13.5px]"><span className="font-medium">{ddmm(c.date)}</span>
                  <span className="text-muted">{c.topUp > 0 ? <>на карту <Money value={c.topUp} /></> : c.toReserve > 0 ? <>в резерв <Money value={c.toReserve} /></> : 'без перевода'}</span></div>
                <div className="mt-1 text-muted">{line('карта', c.expected.card, c.actual.card)}; {line('резерв', c.expected.reserve, c.actual.reserve)}{c.actual.credit != null ? <>; {line(debts.find(d => d.id === c.creditCard)?.short ?? 'кредитка', c.expected.credit, c.actual.credit)}</> : null}
                  {(c.cards ?? []).map(k => <span key={k.id}>; {line(debts.find(d => d.id === k.id)?.short ?? 'кредитка', k.expected, k.actual)}</span>)}</div>
              </div>
            ))}
          </div>
        </section>
      )}
        </>
      )}
      </motion.div>
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <SecondaryButton onClick={() => setStep(Math.max(0, step - 1))} disabled={step === 0}>Назад</SecondaryButton>
        {step < last && <PrimaryButton onClick={() => setStep(step + 1)} disabled={!filled(step)}>{step === last - 1 ? 'К итогу' : 'Далее'}</PrimaryButton>}
      </div>
    </div>
  );
}

function line(name: string, expected: number | null, actual: number): ReactNode {
  if (expected == null) return <>{name} <Money value={actual} /></>;
  const d = round(actual - expected);
  return <>{name} {Math.abs(d) <= MATCH ? 'сошлось' : <Money value={d} sign className={d < 0 ? 'text-neg' : ''} />}</>;
}

/** Кредитка в сверке: что вписано в «Долг» и «Доступно», «Доступно» меньше нуля, «без изменений» */
type CardEntry = { debt: string; avail: string; neg: boolean; same: boolean };
const NO_ENTRY: CardEntry = { debt: '', avail: '', neg: false, same: false };

/** долг по карте: «без изменений» — как по учёту, иначе — вписанная «вся задолженность» из банка */
const debtOf = (c: CardLedger, e: CardEntry): number | null => (e.same ? c.expected : parseAmount(e.debt));

/** вписанное «Доступно»: знак — отдельной кнопкой «−», на цифровой клавиатуре iPhone минуса нет */
function availOf(e: CardEntry): number | null {
  const a = parseAmount(e.avail);
  return a == null ? null : e.neg ? -Math.abs(a) : a;
}

function CardAccount({ c, entry, onEntry, onAddSpend }: {
  c: CardLedger; entry: CardEntry; onEntry: (p: Partial<CardEntry>) => void; onAddSpend: (x: number) => void;
}) {
  const { debt, expected, accrued } = c;
  const limit = debt.limit;
  const v = debtOf(c, entry);
  const a = entry.same ? null : availOf(entry);
  const d = v == null ? null : round(v - expected);
  // проценты банк считает по дням и чуть иначе — разница в пару десятых процента не в счёт
  const near = d != null && Math.abs(d) <= Math.max(MATCH, expected * 0.002);
  // «Доступно» уменьшают только списанные суммы: долг минус занятая часть лимита — проценты, начисленные, но ещё не списанные
  const pending = limit && v != null && a != null ? round(v - (limit - a)) : null;
  const neg = entry.neg || (a ?? 0) < 0;
  // долг больше учёта ровно на проценты, которые банк ещё не списал, — это не трата, кнопку «Добавить трату» не предлагаем
  const interestOnly = d != null && d > 0 && pending != null && pending > MATCH && d <= pending + Math.max(MATCH, expected * 0.002);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 px-1">
        <span className="min-w-0">
          <span className="block truncate text-[14px] font-medium">{debt.name || debt.short}</span>
          <span className="block text-[12px] text-faint">{c.bridge ? 'кредитка моста' : debt.frozen ? 'проверить списания' : 'проверить покупки'}</span>
        </span>
        <button type="button" role="checkbox" aria-checked={entry.same} onClick={() => onEntry({ same: !entry.same })}
          className={`flex min-h-10 shrink-0 items-center gap-2 rounded-full border px-3.5 text-[13px] font-medium transition-colors duration-150 ${entry.same ? 'border-transparent bg-pos/14 text-pos' : 'border-line text-muted'}`}>
          <span className={`grid size-[18px] place-items-center rounded-full border transition-colors duration-150 ${entry.same ? 'border-transparent bg-pos text-white' : 'border-faint'}`}>
            {entry.same && <Check size={12} strokeWidth={3} />}
          </span>
          Без изменений
        </button>
      </div>
      {/* поля друг под другом: рядом суммы с копейками не помещаются. Не label: кнопка «−» перехватывала бы нажатие */}
      <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
        <span className="px-1 text-[13px] text-muted">Долг</span>
        <AmountInput size="sm" label={`${debt.short}: долг, вся задолженность`} value={entry.same ? amountText(expected) : entry.debt} disabled={entry.same}
          onChange={t => onEntry({ debt: t })} />
        <span className="px-1 text-[13px] text-muted">Доступно</span>
        <AmountInput size="sm" label={`${debt.short}: доступно${neg ? ', меньше нуля' : ''}`} value={entry.same ? '' : entry.avail} disabled={entry.same}
          onChange={t => onEntry({ avail: t })}
          prefix={<button type="button" onClick={() => onEntry({ neg: !neg, avail: entry.avail.replace(/^[-−]/, '') })} disabled={entry.same} aria-pressed={neg} aria-label="Доступно меньше нуля"
            className={`grid size-8 shrink-0 place-items-center self-center rounded-full text-[19px] leading-none font-medium transition-colors duration-150 ${neg ? 'bg-ink text-bg' : 'bg-surface-2 text-faint'}`}>−</button>} />
      </div>
      <LimitLine debt={debt} />
      {entry.same
        ? <p className="flex items-center gap-1.5 px-1 text-[13px] text-pos"><Check size={15} strokeWidth={2} /> Без изменений: долг как по учёту — <Money value={expected} /></p>
        : d != null && (near
          ? <p className="flex flex-wrap items-center gap-x-1.5 px-1 text-[13px] text-pos"><Check size={15} strokeWidth={2} /> Сошлось с учётом
              {Math.abs(d) > MATCH && <span className="text-muted">— разница <Money value={Math.abs(d)} />: проценты банк считает по дням</span>}</p>
          : interestOnly
            ? <p className="rounded-2xl bg-info/10 px-4 py-3 text-[13px] leading-snug">Долг больше, чем по учёту, на <Money value={d} /> — это проценты, которые банк начислил, но ещё не списал. После сохранения долг будет как в банке. <span className="text-muted">По учёту <Money value={expected} />.</span></p>
          : <Verdict d={d} expected={expected} extra={accrued > 0 ? <> С процентами с прошлого обновления: <Money value={accrued} />.</> : null}
              less={x => <>Долг меньше, чем по учёту, на <Money value={x} />: погашение или возврат не отмечены.</>}
              more={x => <>Долг больше, чем по учёту, на <Money value={x} />: {c.bridge ? 'покупки с кредитки не внесены' : 'списания с карты не внесены'} или начислены проценты.{' '}
                <button type="button" onClick={() => onAddSpend(x)} className="font-medium text-sea">Добавить трату с карты {num(x)} ₽</button></>} />)}
      {pending != null && !interestOnly && (pending > MATCH
        ? <Note>Из долга <Money value={pending} /> — проценты, которые банк начислил, но ещё не списал: поэтому «Доступно» меньше, чем лимит минус долг.</Note>
        : pending < -MATCH
          ? <Note>По долгу и «Доступно» лимит выходит <Money value={round(v! + a!)} />, а в приложении <Money value={limit!} />. Если в банке так — поправьте лимит.</Note>
          : null)}
      {!limit && !entry.same && a != null && <Note>Укажите лимит — приложение покажет, сколько в долге начисленных процентов.</Note>}
    </div>
  );
}

/** сумма для поля ввода: целые — с пробелами между разрядами, копейки — через запятую */
function amountText(x: number): string {
  const [i, f] = Math.abs(round(x)).toFixed(2).split('.');
  return `${x < 0 ? '−' : ''}${num(Number(i))}${f === '00' ? '' : `,${f}`}`;
}

/** Лимит кредитки: показан под полями, меняется здесь же. Лимит с телефона не перетирается обновлением плана */
function LimitLine({ debt }: { debt: Debt }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const value = parseAmount(text);
  const save = async () => {
    if (value == null || value <= 0) return;
    if (!await writeFinance('updateDebt', debt.id, { limit: round(value) })) return;
    setEditing(false);
    toast(`Лимит ${debt.short}: ${num(value)} ₽`);
  };
  if (editing) {
    return (
      <form onSubmit={e => { e.preventDefault(); save(); }} className="flex items-center gap-2 px-1">
        <span className="shrink-0 text-[13px] text-muted">Лимит</span>
        <input value={text} onChange={e => setText(e.target.value)} inputMode="decimal" autoFocus placeholder="0" aria-label={`Лимит ${debt.short}`}
          className="field h-10 min-w-0 flex-1 !py-1.5" />
        <button type="submit" disabled={value == null || value <= 0} className="shrink-0 px-1 text-[14px] font-medium text-sea disabled:text-faint">Сохранить</button>
        <button type="button" onClick={() => setEditing(false)} className="shrink-0 px-1 text-[14px] text-muted">Отмена</button>
      </form>
    );
  }
  return (
    <div className="flex items-center justify-between gap-3 px-1 text-[12.5px] text-muted">
      <span>{debt.limit ? <>Лимит <Money value={debt.limit} /></> : 'Лимит карты не указан'}</span>
      <button type="button" onClick={() => { setText(debt.limit ? String(debt.limit) : ''); setEditing(true); }} className="py-1 font-medium text-sea">
        {debt.limit ? 'Изменить' : 'Указать лимит'}
      </button>
    </div>
  );
}

function Account({ label, hint, value, onChange, top, children, dot }: { label: string; hint: string; value: string; onChange: (v: string) => void; top?: ReactNode; children?: ReactNode; dot?: string }) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <span className="text-[14px] font-medium">{dot && <span className="mr-2 inline-block size-2.5 rounded-[3px]" style={{ background: dot }} />}{label}</span>
        <span className="text-[12px] text-faint">{hint}</span>
      </div>
      {top}
      <AmountInput value={value} onChange={onChange} size="md" />
      {children}
    </div>
  );
}

function Verdict({ d, expected, less, more, extra }: { d: number; expected: number; less: (x: number) => ReactNode; more: (x: number) => ReactNode; extra?: ReactNode }) {
  if (Math.abs(d) <= MATCH) return <p className="flex items-center gap-1.5 px-1 text-[13px] text-pos"><Check size={15} strokeWidth={2} /> Сошлось с учётом</p>;
  return (
    <p className={`rounded-2xl px-4 py-3 text-[13px] leading-snug ${d < 0 ? 'bg-warn/12' : 'bg-info/10'}`}>
      {d < 0 ? less(-d) : more(d)} <span className="text-muted">По учёту <Money value={expected} />.{extra}</span>
    </p>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="px-1 text-[12.5px] leading-snug text-muted">{children}</p>;
