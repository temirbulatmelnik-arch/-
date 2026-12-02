import { useState } from 'react';
import { AmountInput, Money, PrimaryButton, Row, SecondaryButton } from '../components/ui';
import { cents, LIFE_ACCOUNT, RESERVE_ACCOUNT } from '../domain/accounts';
import { eventsBetween } from '../domain/calendar';
import { addDays, ddmmyyyy } from '../domain/dates';
import { moscowClock } from '../domain/funds';
import { parseAmount } from '../domain/money';
import type { CalEvent } from '../domain/types';
import { uid, useStore } from '../store/store';
import { commitFinance, toast, useCal, useUi, writeFinance } from '../store/ui';
import { useLedger } from './Checkup';

export function ObligationForm({ event }: { event: CalEvent }) {
  const cal = useCal();
  const current = eventsBetween(cal, event.date, event.date).find(row => row.key === event.key) ?? event;
  const { key } = current;
  const book = useStore(s => s.accountBook);
  const mark = useStore(s => s.marks[key]);
  const led = useLedger();
  const held = led.heldForPayments.find(row => row.key === key && row.accountId === LIFE_ACCOUNT)?.amount ?? 0;
  const debt = cal.debts.find(row => row.id === current.debtId);
  const today = moscowClock().date;
  const [account, setAccount] = useState<'life' | 'reserve'>(() => book.paymentAccounts[key] === RESERVE_ACCOUNT ||
    !book.paymentAccounts[key] && !held && debt?.kind === 'card' ? RESERVE_ACCOUNT : LIFE_ACCOUNT);
  const [amount, setAmount] = useState(String(current.amount));
  const [date, setDate] = useState(today);
  const [shortFinal, setShortFinal] = useState(false);
  const [afterSnapshot, setAfterSnapshot] = useState(false);
  const [parts, setParts] = useState({ principal: '', interest: '', fee: '' });
  const [planAmount, setPlanAmount] = useState(String(current.originalAmount ?? current.amount));
  const [planDate, setPlanDate] = useState(current.date);
  const [error, setError] = useState('');
  const [pendingUndo, setPendingUndo] = useState<{ id: string; correct: boolean } | null>(null);
  const card = account === LIFE_ACCOUNT;
  const value = parseAmount(amount) ?? 0;
  const partial = cents(value) < cents(current.amount) && !shortFinal;
  const missing = Math.max(0, cents(value) - cents(held)) / 100;
  const rest = mark?.done || !card ? held : Math.max(0, cents(held) - cents(partial ? current.amount : value)) / 100;
  const records = book.operations.filter(op => !op.legacy && (op.eventKey === key || op.partialFor === key ||
    op.type === 'transfer' && op.shares?.some(share => share.key === key))).slice().reverse();
  const close = () => useUi.getState().set({ event: null });

  async function run(action: 'prepare' | 'pay' | 'return') {
    const saved = await commitFinance(state => state.recordObligation({
      id: uid(), event: current, action, amount: action === 'return' ? rest : value, date, account, afterSnapshot, partial,
      ...(action === 'pay' ? Object.fromEntries(Object.entries(parts).map(([field, raw]) => [field, parseAmount(raw) ?? undefined])) : {}),
    }));
    if (!saved) return;
    if (!saved.value) {
      setError('Проверьте сумму, остатки и дату. Для операции в день банковской сверки подтвердите, что она прошла после неё.');
      return;
    }
    setError('');
    setAfterSnapshot(false);
    if (action === 'pay' && partial) {
      setAmount('');
      setParts({ principal: '', interest: '', fee: '' });
    }
    toast(action === 'prepare' ? 'Перевод записан' : action === 'return' ? 'Возврат в резерв записан' : partial ? 'Часть платежа записана' : 'Платёж записан');
  }

  async function undo(id: string, correct: boolean) {
    const op = book.operations.find(row => row.id === id);
    const saved = await commitFinance(state => state.voidOperation(id));
    if (!saved) return;
    if (!saved.value) {
      setError('Эта запись уже вошла в банковскую сверку или от неё зависит следующее движение. Сначала проверьте связанные записи.');
      return;
    }
    setPendingUndo(null);
    setError('');
    if (correct && op && (op.type === 'expense' || op.type === 'debt_payment')) {
      setAmount(String(op.amount));
      setDate(op.date);
      setAccount(op.accountId === RESERVE_ACCOUNT ? RESERVE_ACCOUNT : LIFE_ACCOUNT);
      setAfterSnapshot(false);
      setShortFinal(!op.partialFor);
      setParts(op.type === 'debt_payment' ? { principal: String(op.principal ?? ''), interest: String(op.interest ?? ''), fee: String(op.fee ?? '') }
        : { principal: '', interest: '', fee: '' });
    }
    toast('Подтверждение отменено');
  }

  const choose = (selected: typeof account) => { setAccount(selected); setAfterSnapshot(false); setError(''); };
  const snapshotDay = led.cardFrom?.date === date || led.reserveFrom?.date === date;
  const knownParts = Object.values(parts).every(raw => !raw || (parseAmount(raw) ?? -1) >= 0);
  return <div className="space-y-4 pt-1">
    <section className="card p-4">
      <Row label="По плану · дата">{ddmmyyyy(current.date)}</Row>
      <Row label="По плану · сумма"><Money value={current.originalAmount ?? current.amount} kopecks /></Row>
      {mark?.done ? <Row label="Оплачено"><Money value={mark.amount ?? current.amount} kopecks /></Row>
        : current.originalAmount != null && <Row label="Осталось оплатить"><Money value={current.amount} kopecks /></Row>}
      {held > 0 && <Row label="На карте под этот платёж"><Money value={held} kopecks /></Row>}
      {current.note && <p className="mt-2 text-sm text-muted">{current.note}</p>}
    </section>

    {!mark?.done && <div className="space-y-3">
      <fieldset>
        <legend className="mb-2 text-sm font-medium">Счёт списания</legend>
        <div className="grid grid-cols-2 gap-2">
          <SecondaryButton aria-pressed={!card} className={!card ? 'ring-1 ring-sea' : ''} onClick={() => choose(RESERVE_ACCOUNT)}>Напрямую с резерва</SecondaryButton>
          <SecondaryButton aria-pressed={card} className={card ? 'ring-1 ring-sea' : ''} onClick={() => choose(LIFE_ACCOUNT)}>Через зарплатную карту ВТБ</SecondaryButton>
        </div>
      </fieldset>
      <div><div className="mb-1 text-sm text-muted">Фактическая сумма платежа</div>
        <AmountInput value={amount} onChange={setAmount} size="md" label="Фактическая сумма платежа" />
      </div>
      {cents(value) > 0 && cents(value) < cents(current.amount) && <label className="flex gap-2 text-sm">
        <input type="checkbox" checked={shortFinal} onChange={e => setShortFinal(e.target.checked)} />
        Банк подтвердил, что этой суммой платёж закрыт
      </label>}
    </div>}

    {(!mark?.done || rest > 0) && <>
      <label className="block text-sm">Фактическая дата операции
        <input type="date" className="field mt-1" value={date} max={today} onChange={e => { setDate(e.target.value); setAfterSnapshot(false); }} />
      </label>
      {snapshotDay && <label className="flex gap-2 text-sm">
        <input type="checkbox" checked={afterSnapshot} onChange={e => setAfterSnapshot(e.target.checked)} />
        Операция прошла после банковской сверки в этот день
      </label>}
    </>}

    {!mark?.done && card && missing > 0 && <section className="card space-y-2 p-4">
      <p className="text-sm">В банковском приложении переведи из резерва на карту <Money value={missing} kopecks />.</p>
      <SecondaryButton className="w-full" onClick={() => run('prepare')} disabled={!date || missing > led.reserve}>Перевод выполнен</SecondaryButton>
    </section>}
    {rest > 0 && <section className="card space-y-2 p-4">
      <p className="text-sm">На карте под этот платёж осталось <Money value={rest} kopecks />. Эту сумму можно вернуть в резерв.</p>
      <SecondaryButton className="w-full" disabled={!date} onClick={() => run('return')}>Подтвердить возврат в резерв</SecondaryButton>
    </section>}

    {!mark?.done && <>
      {(debt || current.economicType === 'debt_payment') && <details className="card p-3 text-sm">
        <summary>Разбивка по выписке</summary>
        {([{ id: 'principal', label: 'Основной долг' }, { id: 'interest', label: 'Проценты' }, { id: 'fee', label: 'Комиссия' }] as const).map(({ id, label }) =>
          <label key={id} className="mt-2 block">{label}
            <input className="field mt-1" inputMode="decimal" value={parts[id]} onChange={e => setParts({ ...parts, [id]: e.target.value })} />
          </label>)}
        <p className="mt-2 text-muted">При неизвестной разбивке оставь поля пустыми.</p>
      </details>}
      <PrimaryButton disabled={!date || value <= 0 || !knownParts || (card && missing > 0)} onClick={() => run('pay')}>Платёж оплачен</PrimaryButton>
      {partial && value > 0 && <p className="text-sm text-muted">После списания останется <Money value={(cents(current.amount) - cents(value)) / 100} kopecks /> к оплате.</p>}
    </>}
    {error && <p role="alert" className="text-sm text-neg">{error}</p>}

    {!!records.length && <details className="card space-y-2 p-3 text-sm">
      <summary>Подтверждения по платежу</summary>
      {records.map(op => <div key={op.id} className="border-t border-line pt-2">
        <Row label={op.status === 'voided' ? 'Отменено' : op.type === 'transfer' ? op.purpose === 'return' ? 'Возврат' : 'Подготовка' : op.partialFor ? 'Частичная оплата' : 'Оплата'}>
          {ddmmyyyy(op.date)} · <Money value={op.amount} kopecks />
        </Row>
        {op.status === 'confirmed' && op.origin !== 'bank' && (pendingUndo?.id === op.id ?
          <div className="space-y-2 pb-2">
            <p>{pendingUndo.correct ? 'Отменить текущую запись и ввести верную?' : 'Отменить подтверждение в журнале?'}</p>
            <div className="flex gap-2">
              <SecondaryButton onClick={() => undo(op.id, pendingUndo.correct)}>Подтвердить отмену</SecondaryButton>
              <button type="button" className="min-h-11 px-2 text-sea" onClick={() => setPendingUndo(null)}>Назад</button>
            </div>
          </div> : <div className="flex gap-3 text-sea">
            {(op.type === 'expense' || op.type === 'debt_payment') && <button type="button" className="min-h-11" onClick={() => setPendingUndo({ id: op.id, correct: true })}>Исправить</button>}
            <button type="button" className="min-h-11" onClick={() => setPendingUndo({ id: op.id, correct: false })}>Отменить запись</button>
          </div>)}
      </div>)}
    </details>}

    {mark?.done && records.length === 0 && <SecondaryButton className="w-full" onClick={async () => {
      if (!confirm('Снять историческую отметку оплаты?')) return;
      if (!await writeFinance('markEvent', current, false)) return;
      if (useStore.getState().marks[key]?.done) setError('Отметка связана с банковской операцией.');
    }}>Снять отметку</SecondaryButton>}
    {!mark?.done && <details className="card space-y-2 p-3 text-sm">
      <summary>Изменить план</summary>
      <AmountInput value={planAmount} onChange={setPlanAmount} size="md" label="Запланированная сумма" />
      <label className="block">Дата платежа<input className="field mt-1" type="date" value={planDate} onChange={e => setPlanDate(e.target.value)} /></label>
      {current.prepareOn && <label className="block">Дата подготовки<input className="field mt-1" type="date" max={addDays(current.date, -1)}
        value={current.prepareOn} onChange={e => { if (e.target.value < current.date) void writeFinance('setOverride', key, { prepareOn: e.target.value || undefined }); }} /></label>}
      <SecondaryButton onClick={async () => {
        const planned = parseAmount(planAmount);
        if (planned == null || planned < 0 || !planDate) return;
        if (await writeFinance('setOverride', key, { amount: planned, date: planDate })) close();
      }}>Сохранить план</SecondaryButton>
      <SecondaryButton onClick={async () => { if (await writeFinance('clearOverride', key)) close(); }}>Вернуть расчётный план</SecondaryButton>
    </details>}
  </div>;
}
