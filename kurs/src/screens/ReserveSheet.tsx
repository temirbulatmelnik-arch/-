// Резерв: баланс, сколько он должен держать до следующей премии, история движений.
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Field, Money, PrimaryButton, SecondaryButton, Segmented, Sheet } from '../components/ui';
import { addMonths, ddmm, monthIn, monthKey, monthsBetween } from '../domain/dates';
import { parseAmount, rub } from '../domain/money';
import { nextBonusMonth, RESERVE_BUFFER, shortfallFor } from '../domain/plan';
import { useLedger } from './Checkup';
import { SnapshotReview } from '../components/SnapshotReview';
import { accountMovement, RESERVE_ACCOUNT, rubles } from '../domain/accounts';
import { useStore } from '../store/store';
import { commitFinance, toast, useToday, useUi, writeFinance } from '../store/ui';
import { exchangeRevision } from '../domain/exchange';

export function ReserveSheet() {
  const open = useUi(s => s.reserve);
  const set = useUi(s => s.set);
  return (
    <Sheet open={open} onClose={() => set({ reserve: false })} title="Резерв">
      {open && <Body />}
    </Sheet>
  );
}

type Mode = 'out' | 'in' | 'set';

function Body() {
  const now = useToday();
  const [log, debts, operations] = useStore(useShallow(s => [s.reserveLog, s.debts, s.accountBook.operations]));
  const led = useLedger();
  const { reserve } = led;
  const recent = [...log, ...operations.filter(op => op.status === 'confirmed' && op.date <= now &&
    !op.legacyExpense && accountMovement(op, RESERVE_ACCOUNT) !== 0).map(op => ({
      id: `bank:${op.id}`, date: op.date, at: op.at, amount: rubles(accountMovement(op, RESERVE_ACCOUNT)),
      note: op.type === 'transfer' && op.purpose === 'weekly' ? 'Пополнение недели' : op.type === 'transfer' && op.purpose === 'sweep'
        ? 'Перевод полученного дохода' : op.type === 'transfer' && op.purpose === 'return' ? 'Возврат остатка' : op.note ?? 'Банковская операция',
    }))].sort((a, b) => (b.at ?? b.date).localeCompare(a.at ?? a.date)).slice(0, 30);
  const [mode, setMode] = useState<Mode>('out');
  const [snapshotRevision, setSnapshotRevision] = useState(() => exchangeRevision(useStore.getState()));
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const value = parseAmount(amount) ?? 0;

  const month = monthKey(now);
  const next = nextBonusMonth(month);
  const months = Array.from({ length: Math.max(0, monthsBetween(month, next) - 1) }, (_, i) => addMonths(month, i + 1));
  // резерв должен держать подушку и нехватку за оставшиеся месяцы до премии (текущий месяц тоже ещё не прожит)
  const need = RESERVE_BUFFER + [month, ...months].reduce((s, m) => s + shortfallFor(m, debts), 0);

  const apply = async () => {
    if (mode === 'set') {
      const saved = await commitFinance(state => {
        if (exchangeRevision(state) !== snapshotRevision) return false;
        state.setReserve(value, note.trim() || 'Сверка с банком');
        return true;
      });
      if (!saved) return;
      if (!saved.value) { toast('Данные изменились. Откройте сверку заново и проверьте остаток'); return; }
      setSnapshotRevision(exchangeRevision(useStore.getState()));
    } else if (!await writeFinance('moveReserve', mode === 'in' ? value : -value, note.trim() || (mode === 'in' ? 'Пополнение' : 'Нехватка зарплаты'))) return;
    toast('Резерв обновлён');
    setAmount(''); setNote('');
  };

  return (
    <div className="space-y-4 pt-1">
      <div className="card p-5">
        <div className="text-[13px] font-medium text-muted">Сейчас</div>
        <Money value={reserve} kopecks approx={!led.reserveVerified || led.reconciliation.some(issue => issue.accountId === RESERVE_ACCOUNT && issue.kind === 'snapshot_order')} className="figure mt-1 block text-[40px] leading-none" />
        {led.reservePosted != null && led.reservePosted !== reserve && <p className="text-[13px] text-muted">Проведённый остаток <Money value={led.reservePosted} kopecks /></p>}
        {led.reserveFrom && <p className="mt-1 text-[13px] text-muted">Последняя сверка · {ddmm(led.reserveFrom.date)} · <Money value={led.reserveFrom.amount} kopecks /></p>}
        {led.reconciliation.some(issue => issue.accountId === RESERVE_ACCOUNT) && <p className="mt-1 text-[13px] text-warn">У части операций резерва требуется сверка даты или источника.</p>}
        <p className={`mt-2 text-[13.5px] leading-snug ${reserve < need ? 'text-warn' : 'text-muted'}`}>
          До премии {monthIn(next)} резерв должен держать ≈ {rub(need)}: {rub(RESERVE_BUFFER)} на непредвиденное и нехватку зарплаты за {[month, ...months].length} мес.
          {reserve < need ? ' Сейчас меньше — трать строго по недельному лимиту.' : ''}
        </p>
      </div>

      <SnapshotReview ledger={led} accountId={RESERVE_ACCOUNT} />
      <div className="card space-y-3 p-4">
        <Segmented<Mode> value={mode} onChange={next => {
          if (next === 'set') {
            setSnapshotRevision(exchangeRevision(useStore.getState()));
            setAmount('');
          }
          setMode(next);
        }} options={[{ id: 'out', label: 'Взял' }, { id: 'in', label: 'Положил' }, { id: 'set', label: 'Сверить' }]} />
        <Field label={mode === 'set' ? 'Баланс в приложении банка' : 'Сумма'} hint={mode === 'out' ? 'Только нехватка по плану, здоровье и срочное.' : mode === 'set' ? 'Или загрузите скриншот накопительного счёта.' : undefined}>
          <input value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal" placeholder="0" className="field text-[18px] font-medium" />
        </Field>
        {mode !== 'set' && <input value={note} onChange={e => setNote(e.target.value)} placeholder="На что" className="field" />}
        <PrimaryButton onClick={apply} disabled={mode === 'set' ? parseAmount(amount) == null : value <= 0}>Сохранить</PrimaryButton>
      </div>

      <div>
        <div className="mb-2 px-1 text-[13px] font-medium text-muted">История</div>
        <div className="card divide-y divide-line overflow-hidden">
          {recent.map(m => (
            <div key={m.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
              <span className="min-w-0"><span className="block truncate text-[14px] font-medium">{m.note}</span><span className="text-[12px] text-faint">{ddmm(m.date)}</span></span>
              <span className={`shrink-0 text-[14px] font-medium ${m.amount >= 0 ? 'text-sea' : ''}`}>{rub(m.amount, { sign: true })}</span>
            </div>
          ))}
        </div>
      </div>
      <SecondaryButton onClick={() => useUi.getState().set({ reserve: false, bonus: {} })} className="w-full">Пришла премия — распределить</SecondaryButton>
    </div>
  );
}
