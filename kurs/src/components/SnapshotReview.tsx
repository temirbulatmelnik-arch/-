import { RESERVE_ACCOUNT, LIFE_ACCOUNT } from '../domain/accounts';
import { ddmm } from '../domain/dates';
import type { Ledger } from '../domain/ledger';
import { useStore } from '../store/store';
import { toast, writeFinance } from '../store/ui';
import { Money, SecondaryButton } from './ui';

export function SnapshotReview({ ledger, accountId }: { ledger: Ledger; accountId?: string }) {
  const book = useStore(s => s.accountBook);
  const issues = ledger.reconciliation.filter(issue => (!accountId || issue.accountId === accountId) &&
    (issue.kind === 'snapshot_order' || issue.kind === 'snapshot_edit' || issue.kind === 'journal_integrity' || !accountId && issue.kind === 'unknown_route'));
  if (!issues.length) return null;
  const names = Object.fromEntries(book.accounts.map(account => [account.id, account.name]));
  const accountName = (id: string) => id === LIFE_ACCOUNT ? 'Карта жизни' : id === RESERVE_ACCOUNT ? 'Резерв' : names[id] ?? 'Счёт требует уточнения';
  return <section aria-label="Сверка операций" className="card space-y-3 p-3 text-[13px]">
    <h3 className="font-medium">Сверка операций</h3>
    {issues.map((issue, index) => {
      const op = book.operations.find(row => row.id === issue.operationId);
      const resolve = async (order: 'included' | 'after') => {
        if (issue.snapshotId && await writeFinance('resolveSnapshotOrder', issue.accountId, issue.snapshotId, issue.operationId, order)) toast('Решение сверки сохранено');
      };
      return <div key={`${issue.operationId}:${issue.accountId}:${index}`} className="space-y-2 border-t border-line pt-2">
        <p>{op?.note ?? 'Операция'} · {ddmm(issue.date)} · {accountName(issue.accountId)} · <Money value={issue.amount} kopecks /></p>
        {issue.kind === 'snapshot_order' ? <>
          <p className="text-muted">Проверьте, вошла ли операция в банковский снимок. Если её ещё не было в остатке, расчёт изменится на <Money value={issue.effect ?? 0} sign kopecks />.</p>
          {issue.snapshotId && <div className="flex flex-wrap gap-2">
            <SecondaryButton onClick={() => resolve('included')}>Уже в остатке</SecondaryButton>
            <SecondaryButton onClick={() => resolve('after')}>Ещё не в остатке</SecondaryButton>
          </div>}
        </> : <>
          <p className="text-muted">{issue.kind === 'snapshot_edit' ? 'Запрос на исправление сохранён. Проверьте исходное списание или возврат по выписке.'
            : issue.kind === 'unknown_route' ? 'Уточните банковский счёт по выписке.' : 'Журнал требует проверки. Досрочное погашение по расчёту недоступно.'}</p>
          {issue.kind === 'snapshot_edit' && issue.snapshotId && issue.relatedId && <SecondaryButton onClick={async () => {
            if (await writeFinance('dismissSnapshotEdit', issue.snapshotId!, issue.relatedId!)) toast('Запрос снят');
          }}>Снять запрос</SecondaryButton>}
        </>}
      </div>;
    })}
  </section>;
}
