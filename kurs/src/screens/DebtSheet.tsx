import { accountOptions, RESERVE_ACCOUNT } from '../domain/accounts';
import { useLedger } from './Checkup';
// Карточка долга: обновить остаток, внести досрочно, условия. И форма нового долга.
import { Lock, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Field, Money, PrimaryButton, SecondaryButton, Segmented, Sheet, Switch } from '../components/ui';
import { ddmmyyyy, monthName, relDays } from '../domain/dates';
import { parseAmount, pct, rub } from '../domain/money';
import type { Debt, DebtKind } from '../domain/types';
import { useStore } from '../store/store';
import { commitFinance, toast, useToday, useUi, writeFinance } from '../store/ui';
import { exchangeRevision } from '../domain/exchange';

export function DebtSheet() {
  const id = useUi(s => s.debt);
  const debt = useStore(s => s.debts.find(d => d.id === id));
  const set = useUi(s => s.set);
  return (
    <Sheet open={!!debt} onClose={() => set({ debt: null })} title={debt?.short ?? ''}>
      {debt && <Body key={debt.id} d={debt} />}
    </Sheet>
  );
}

const ruleText = (d: Debt) => {
  switch (d.rule.type) {
    case 'fixed': return `Фиксированный платёж ${rub(d.rule.amount)}`;
    case 'annuity': return `Аннуитет ${rub(d.rule.amount)} до ${ddmmyyyy(d.rule.endDate)}; досрочка уменьшает платёж`;
    case 'interestPlus': return `Проценты за месяц + ${pct(d.rule.share)} долга${d.rule.min ? `, не меньше ${rub(d.rule.min)}` : ''}`;
    case 'schedule': return `По графику: ${d.rule.items.map(i => `${rub(i.amount)} ${ddmmyyyy(i.date)}`).join(', ')}`;
  }
};

function Body({ d }: { d: Debt }) {
  const now = useToday();
  const book = useStore(s => s.accountBook);
  const projected = useLedger().debtBalances[d.id];
  const set = useUi(s => s.set);
  const [balance, setBalance] = useState(String(d.balance));
  const [snapshotRevision, setSnapshotRevision] = useState(() => exchangeRevision(useStore.getState()));
  const [extra, setExtra] = useState('');
  const [account, setAccount] = useState(RESERVE_ACCOUNT);
  const [principal, setPrincipal] = useState('');
  const [interestPart, setInterestPart] = useState('');
  const [fee, setFee] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const principalValue = parseAmount(principal);
  const extraValue = parseAmount(extra) ?? 0;
  const interest = (d.balance * d.rate) / 12;
  const saveBalance = async (value: number, closure?: boolean) => {
    const saved = await commitFinance(state => {
      if (exchangeRevision(state) !== snapshotRevision) return false;
      state.updateDebt(d.id, { balance: value, ...(closure === undefined ? {} : { closed: closure, closedOn: closure ? now : undefined }) });
      return true;
    });
    if (!saved) return;
    if (!saved.value) { toast('Данные изменились. Откройте долг заново и проверьте остаток'); return; }
    setSnapshotRevision(exchangeRevision(useStore.getState()));
    toast(closure ? 'Закрытие договора записано' : 'Остаток обновлён');
  };

  return (
    <div className="space-y-4 pt-1">
      <div className="card p-5">
        <div className="text-[13px] font-medium text-muted">{d.name}</div>
        <Money value={projected.estimated} className="figure mt-1 block text-[40px] leading-none" />
        <div className="mt-2 flex flex-wrap gap-1.5 text-[12.5px]">
          <span className="rounded-full bg-surface-2 px-2.5 py-1 font-medium">ставка {pct(d.rate)}</span>
          {d.limit && <span className="rounded-full bg-surface-2 px-2.5 py-1 font-medium">лимит {rub(d.limit)}</span>}
          <span className="rounded-full bg-surface-2 px-2.5 py-1 font-medium">≈ {rub(interest)} процентов в месяц</span>
          {d.targetClose && <span className="rounded-full bg-sea/12 px-2.5 py-1 font-medium text-sea">закрыть: {monthName(d.targetClose)}</span>}
        </div>
        {d.frozen && !d.closed && (
          <p className="mt-3 flex items-start gap-2 rounded-xl bg-neg/10 p-3 text-[13.5px] leading-snug text-neg">
            <Lock size={16} className="mt-0.5 shrink-0" /> Заморожена: только гасим. Банк предложит поднять лимит — отказ.
          </p>
        )}
        <p className="mt-3 text-[13.5px] leading-snug text-muted">{ruleText(d)}. Платёж {d.dueDay === 'last' ? 'до последнего дня месяца' : `${d.kind === 'card' ? 'до ' : ''}${d.dueDay}-го числа`}.</p>
        {d.note && <p className="mt-2 text-[13.5px] leading-snug">{d.note}</p>}
        <p className="mt-2 text-[12px] text-muted">
          {projected.confirmed == null ? 'Банковская сверка не подтверждена' : <>В банке <Money value={projected.confirmed} /> · операций после сверки <Money value={projected.delta} sign /></>}
          {projected.unknownPrincipal > 0 && <> · требуется разбивка <Money value={projected.unknownPrincipal} /></>}
        </p>
        <details className="mt-3 rounded-xl bg-surface-2 p-3 text-[13px]">
          <summary className="font-medium text-sea">Из чего состоит оценка долга</summary>
          <p className="mt-2">База расчёта <Money value={projected.basis} kopecks />
            {projected.anchor ? <> · {ddmmyyyy(projected.anchor.date)}
              {projected.anchor.at && <> · {new Date(projected.anchor.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</>}
              {projected.basisKind === 'recorded' && ' · отметка об обновлении'}</> : ' · дата сверки отсутствует'}</p>
          <p>После точки отсчёта: покупки <Money value={projected.added.purchases} kopecks /> · комиссии <Money value={projected.added.fees} kopecks />
            {' · '}проведённые проценты <Money value={projected.added.interest} kopecks /></p>
          <p>Выдачи <Money value={projected.added.loanDisbursements} kopecks /> · погашено тело <Money value={projected.added.principal} kopecks />
            {' · '}возвраты <Money value={projected.added.refunds} kopecks /></p>
          <p>Оценочные проценты <Money value={projected.estimatedInterest} kopecks /> · итог <Money value={projected.estimated} kopecks /></p>
          {Object.values(projected.alreadyCovered).some(Boolean) && <p className="mt-2 text-muted">
            В базе или до сверки: покупки <Money value={projected.alreadyCovered.purchases} kopecks /> · комиссии <Money value={projected.alreadyCovered.fees} kopecks />
            {' · '}прочие движения <Money value={projected.alreadyCovered.interest + projected.alreadyCovered.loanDisbursements + projected.alreadyCovered.refunds + projected.alreadyCovered.principal} kopecks />
          </p>}
          {Object.values(projected.missingTime).some(Boolean) && <p className="text-warn">Часть операций относится к дню сверки. Для них точное время не установлено.</p>}
          {!!projected.classifiedLoanHistory && <p className="text-muted">Исторические выдачи без повторной проводки <Money value={projected.classifiedLoanHistory} kopecks /></p>}
        </details>
        <Field label="Счёт списания по графику">
          <p className="text-[13px]">Карта жизни</p>
        </Field>
        {d.updatedAt && <p className="mt-2 text-[12px] text-faint">Остаток обновлён {relDays(now, d.updatedAt.slice(0, 10))}</p>}
      </div>

      {!d.closed && (
        <>
          <div className="card space-y-3 p-4">
            <Field label="Текущий остаток (из приложения банка)" hint="Укажите сумму задолженности из банка на сегодня.">
              <input value={balance} onChange={e => setBalance(e.target.value)} inputMode="decimal" className="field text-[18px] font-medium" />
            </Field>
            <SecondaryButton className="w-full" disabled={parseAmount(balance) == null || parseAmount(balance) === d.balance}
              onClick={() => saveBalance(parseAmount(balance)!)}>Сохранить остаток</SecondaryButton>
          </div>

          <div className="card space-y-3 p-4">
            <Field label="Учесть досрочный платёж" hint="Укажите списание, которое уже отражено в приложении банка.">
              <input value={extra} onChange={e => setExtra(e.target.value)} inputMode="decimal" placeholder="0" className="field text-[18px] font-medium" />
            </Field>
            <Field label="Счёт списания"><select className="field" value={account} onChange={e => setAccount(e.target.value)}>
              {accountOptions(book).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></Field>
            <Field label="Погашено тела долга по выписке"><input className="field" inputMode="decimal" value={principal} onChange={e => setPrincipal(e.target.value)} /></Field>
            <Field label="Проценты по выписке"><input className="field" inputMode="decimal" value={interestPart} onChange={e => setInterestPart(e.target.value)} /></Field>
            <Field label="Комиссия по выписке"><input className="field" inputMode="decimal" value={fee} onChange={e => setFee(e.target.value)} /></Field>
            <label className="flex min-h-11 items-center gap-2 text-[13px]"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /> Банк уже списал деньги</label>
            <PrimaryButton disabled={!confirmed || extraValue <= 0 || principalValue == null} onClick={async () => {
              const saved = await commitFinance(state => state.prepay(d.id, extraValue, account, { bankConfirmed: true, principal: principalValue!, interest: parseAmount(interestPart) ?? undefined, fee: parseAmount(fee) ?? undefined }));
              if (!saved) return;
              const ok = saved.value;
              if (ok) { setExtra(''); setPrincipal(''); setInterestPart(''); setFee(''); setConfirmed(false); }
              toast(ok ? 'Досрочный платёж учтён' : 'Проверьте разбивку и выписку: такой платёж уже может быть в истории');
            }}>Подтвердить платёж</PrimaryButton>
          </div>
          {(d.balance < 0.01 || projected.estimated < 0.01) && <SecondaryButton className="w-full" onClick={async () => {
            if (window.confirm('Подтвердите, что в банке нет задолженности и договор закрыт.')) {
              await saveBalance(0, true);
            }
          }}>Подтвердить закрытие договора</SecondaryButton>}
        </>
      )}

      {d.closed && (
        <SecondaryButton className="w-full" onClick={() => saveBalance(Math.max(1, parseAmount(balance) ?? 1), false)}>Открыть снова</SecondaryButton>
      )}
      <button type="button" onClick={async () => { if (confirm(`Удалить «${d.short}» из приложения?`) && await writeFinance('removeDebt', d.id)) set({ debt: null }); }}
        className="flex w-full items-center justify-center gap-1.5 py-2 text-[13px] font-medium text-faint"><Trash2 size={14} /> Удалить долг из приложения</button>
    </div>
  );
}

export function NewDebtSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Новый долг">
      {open && <NewDebt onClose={onClose} />}
    </Sheet>
  );
}

function NewDebt({ onClose }: { onClose: () => void }) {
  const debts = useStore(s => s.debts);
  const [kind, setKind] = useState<DebtKind>('card');
  const [name, setName] = useState('');
  const [balance, setBalance] = useState('');
  const [rate, setRate] = useState('');
  const [payment, setPayment] = useState('');
  const [day, setDay] = useState('');
  const [frozen, setFrozen] = useState(true);
  const b = parseAmount(balance), r = parseAmount(rate), p = parseAmount(payment), dd = Number(day);
  const ok = name.trim() && b != null && b > 0 && r != null && dd >= 1 && dd <= 31 && (kind === 'card' || (p != null && p > 0));

  const save = async () => {
    if (!ok) return;
    const id = `${name.trim().toLowerCase().replace(/[^a-zа-я0-9]+/gi, '-')}-${Date.now().toString(36)}`;
    if (!await writeFinance('addDebt', {
      id, name: name.trim(), short: name.trim(), kind, balance: b!, startBalance: b!, rate: r! / 100, dueDay: dd,
      rule: kind === 'card' ? { type: 'interestPlus', share: 0.03 } : { type: 'fixed', amount: p! },
      frozen: kind === 'card' ? frozen : false, order: Math.max(0, ...debts.map(x => x.order)) + 1, closed: false, updatedAt: new Date().toISOString(),
    })) return;
    toast('Долг добавлен');
    onClose();
  };

  return (
    <div className="space-y-3 pt-1">
      <Segmented<DebtKind> value={kind} onChange={setKind} options={[{ id: 'card', label: 'Кредитка' }, { id: 'loan', label: 'Кредит' }, { id: 'split', label: 'Сплит/рассрочка' }]} />
      <Field label="Название"><input value={name} onChange={e => setName(e.target.value)} placeholder="Например, Кредитка Озон" className="field" /></Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Остаток, ₽"><input value={balance} onChange={e => setBalance(e.target.value)} inputMode="decimal" className="field" /></Field>
        <Field label="Ставка, % годовых"><input value={rate} onChange={e => setRate(e.target.value)} inputMode="decimal" className="field" /></Field>
        <Field label={kind === 'card' ? 'Платёж (оценка)' : 'Платёж, ₽'} hint={kind === 'card' ? 'Считается сам: проценты + 3% долга' : undefined}>
          <input value={payment} onChange={e => setPayment(e.target.value)} inputMode="decimal" disabled={kind === 'card'} className="field disabled:opacity-50" />
        </Field>
        <Field label="День платежа"><input value={day} onChange={e => setDay(e.target.value)} inputMode="numeric" placeholder="1–31" className="field" /></Field>
      </div>
      {kind === 'card' && <Switch checked={frozen} onChange={setFrozen} label="Заморозить: с неё не тратим" />}
      <PrimaryButton onClick={save} disabled={!ok}>Добавить</PrimaryButton>
    </div>
  );
}
