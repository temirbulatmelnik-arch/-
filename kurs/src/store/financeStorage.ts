import { sha256 } from '@noble/hashes/sha2.js';
import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate';
import { persist, type PersistOptions, type PersistStorage, type StorageValue } from 'zustand/middleware';
import type { StateCreator, StoreApi } from 'zustand';
import { expenseOperation, linkedExpenseId, type AccountBook, type AccountOperation } from '../domain/accounts';
import type { Expense } from '../domain/types';
import type { createLiveFinance, LiveProfile } from './liveFinance';

export const FINANCE_SCHEMA = 11;
export const LEGACY_KEY = 'kurs';
export const FINANCE_KEY = 'kurs:journal-v11';
export const PREVIOUS_FINANCE_KEY = 'kurs:journal-v10';
export const MIGRATION_BACKUP_KEY = 'kurs:before-1.0';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type FinanceStorageProblem = 'storage' | 'quota' | 'verification' | 'other-version' | 'changed' | 'archive' | 'legacy-conflict';
type CompactBook = Omit<AccountBook, 'operations'> & { operations: (AccountOperation | { expenseRef: string })[] };
type FinancialData = { expenses?: Expense[]; accountBook?: AccountBook };
type CompactData = Omit<FinancialData, 'accountBook'> & { accountBook?: CompactBook };

const subscribers = new Set<() => void>();
let problem: FinanceStorageProblem | null = null;
export const migrationProblem = () => problem;
export const reportFinanceArchiveProblem = () => updateProblem('archive');
export const reportFinanceStorageUnavailable = () => updateProblem('storage');
export function subscribeMigration(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
function updateProblem(next: typeof problem) {
  if (next === problem) return;
  problem = next;
  for (const listener of subscribers) listener();
}

export const digest = (raw: string) => Array.from(sha256(new TextEncoder().encode(raw)), byte => byte.toString(16).padStart(2, '0')).join('');

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_, input: unknown) => input !== null && typeof input === 'object' && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : input);
}

/** Старые записи хранят сумму и категорию в расходе. Обычную проводку мы восстанавливаем по его ID.
 *  Оригинальные нестандартные проводки сохраняются полностью, в прежнем порядке. */
function compact(state: FinancialData): CompactData {
  if (!state.accountBook || !state.expenses) return state;
  const book = state.accountBook;
  const expenses = new Map(state.expenses.map(expense => [expense.id, expense]));
  return {
    ...state,
    accountBook: { ...book, operations: book.operations.map(op => {
      const expenseRef = linkedExpenseId(op);
      const expense = expenseRef ? expenses.get(expenseRef) : undefined;
      return expense && op.legacyExpense && stableJson(expenseOperation(expense, book)) === stableJson(op)
        ? { expenseRef: expense.id } : op;
    }) },
  };
}

function expand(state: CompactData): FinancialData {
  if (!state.accountBook) return state as FinancialData;
  const book: AccountBook = { ...state.accountBook, operations: [] };
  const expenses = new Map(state.expenses?.map(expense => [expense.id, expense]));
  for (const entry of state.accountBook.operations) {
    if ('expenseRef' in entry) {
      const expense = expenses.get(entry.expenseRef);
      if (!expense) throw new Error('missing expense reference');
      book.operations.push(expenseOperation(expense, book));
    } else {
      book.operations.push(entry);
    }
  }
  return { ...state, accountBook: book };
}

type WithSnapshots = FinancialData & { imports?: { snapshot: FinancialData }[] };
function transformSnapshots(state: WithSnapshots, transform: (value: FinancialData) => CompactData) {
  return { ...transform(state), ...(state.imports ? { imports: state.imports.map(entry => ({ ...entry, snapshot: transform(entry.snapshot) })) } : {}) };
}

export function packFinanceState(state: WithSnapshots): string {
  return JSON.stringify(transformSnapshots(state, compact));
}

export function unpackFinanceState<T extends WithSnapshots>(payload: string): T {
  const state = JSON.parse(payload) as CompactData & { imports?: { snapshot: CompactData }[] };
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('invalid archive');
  return {
    ...expand(state),
    ...(state.imports ? { imports: state.imports.map(entry => ({ ...entry, snapshot: expand(entry.snapshot) })) } : {}),
  } as T;
}

type Payload = { payload: string; checksum: string; encoding?: 'deflate' };
type Archive = Payload & { version: number; legacyChecksum: string | null; previousChecksum?: string | null };
type Backup = Payload & { version: number; createdAt: string };

function checkedPayload(record: Payload) {
  if (typeof record.payload !== 'string') throw new Error('missing archive payload');
  const { encoding } = record;
  if (encoding !== undefined && encoding !== 'deflate') throw new Error('unknown archive encoding');
  const payload = encoding === 'deflate'
    ? strFromU8(inflateSync(strToU8(atob(record.payload), true))) : record.payload;
  if (digest(payload) !== record.checksum) throw new Error('invalid archive checksum');
  return payload;
}

function compressedRecord(record: Payload, raw: string) {
  const payload = btoa(strFromU8(deflateSync(strToU8(record.payload), { level: 1 }), true));
  const compact = { ...record, payload, encoding: 'deflate' as const };
  const encoded = JSON.stringify(compact);
  if (encoded.length >= raw.length) return null;
  if (checkedPayload(compact) !== record.payload) throw new Error('archive compression changed the payload');
  return encoded;
}

const isQuotaError = (error: unknown) => typeof error === 'object' && error !== null && (
  ('name' in error && ['QuotaExceededError', 'QUOTA_EXCEEDED_ERR', 'NS_ERROR_DOM_QUOTA_REACHED'].includes(String(error.name))) ||
  ('code' in error && (error.code === 22 || error.code === 1014)));

function verifiedWrite(storage: Storage, key: string, raw: string) {
  storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) throw new Error('archive read-back failed');
}

function writeRecord(storage: Storage, key: string, record: Payload, preferCompact = false) {
  const raw = JSON.stringify(record);
  if (!preferCompact) {
    try {
      verifiedWrite(storage, key, raw);
      return { raw, compact: false };
    } catch (error) {
      if (!isQuotaError(error)) throw error;
    }
  }
  const compact = compressedRecord(record, raw);
  verifiedWrite(storage, key, compact ?? raw);
  return { raw: compact ?? raw, compact: compact != null };
}

export function readMigrationBackup(storage: Storage, allowChangedPrior = false): StorageValue<unknown> | null {
  const previous = storage.getItem(PREVIOUS_FINANCE_KEY);
  const current = storage.getItem(FINANCE_KEY);
  if (previous) {
    const old = JSON.parse(previous) as Archive;
    if (old.version !== 10) throw new Error('invalid prior archive version');
    const payload = checkedPayload(old);
    if (current) {
      let expected: string | null | undefined;
      try { expected = (JSON.parse(current) as Archive).previousChecksum; } catch { /* The source archive is verified independently. */ }
      if (!allowChangedPrior && expected && expected !== digest(previous)) throw new Error('prior archive changed');
    }
    return { version: 10, state: unpackFinanceState(payload) };
  }
  const raw = storage.getItem(MIGRATION_BACKUP_KEY);
  if (!raw) return null;
  const backup = JSON.parse(raw) as Backup;
  const original = JSON.parse(checkedPayload(backup)) as StorageValue<unknown>;
  if ((original.version ?? 0) !== backup.version) throw new Error('invalid backup version');
  return original;
}

export function createFinanceStorage<T extends WithSnapshots>(getStorage: () => Storage,
  prepare: (state: unknown, version: number) => T, verify: (before: T, after: T) => boolean, normalize: (state: T) => T = state => state,
  report = updateProblem,
): PersistStorage<T, boolean> {
  let activeRaw: string | null = null;
  let sourceRaw: string | null = null;
  let previousRaw: string | null = null;
  let previousChecksum: string | null = null;
  let sourceChecksum: string | null = null;
  let blocked = false;
  let compactActive = false;

  const fail = (reason: FinanceStorageProblem): never => {
    blocked = true;
    report(reason);
    throw new Error('finance storage unavailable');
  };
  const archive = (state: T): Archive => {
    const payload = packFinanceState(state);
    return { version: FINANCE_SCHEMA, payload, checksum: digest(payload), legacyChecksum: sourceChecksum, previousChecksum };
  };
  const storageOrFail = () => {
    try { return getStorage(); } catch { return fail('storage'); }
  };
  const failWrite = (error: unknown): never => fail(isQuotaError(error) ? 'quota' : 'storage');
  const writeActive = (storage: Storage, record: Archive, preferCompact = compactActive) => {
    const written = writeRecord(storage, FINANCE_KEY, record, preferCompact);
    activeRaw = written.raw;
    compactActive = written.compact;
  };

  return {
    getItem() {
      const storage = storageOrFail();
      const current = storage.getItem(FINANCE_KEY);
      const original = storage.getItem(LEGACY_KEY);
      previousRaw = storage.getItem(PREVIOUS_FINANCE_KEY);
      previousChecksum = previousRaw == null ? null : digest(previousRaw);
      blocked = false;
      compactActive = false;
      activeRaw = current;
      sourceRaw = original;
      sourceChecksum = original == null ? null : digest(original);
      if (current != null) {
        try {
          const row = JSON.parse(current) as Archive;
          if (row.version !== FINANCE_SCHEMA) fail('other-version');
          const state = unpackFinanceState<T>(checkedPayload(row));
          compactActive = row.encoding === 'deflate';
          if (row.legacyChecksum !== sourceChecksum || (row.previousChecksum ?? null) !== previousChecksum) {
            blocked = true;
            report('changed');
          } else report(null);
          return { version: FINANCE_SCHEMA, state };
        } catch {
          if (blocked) throw new Error('finance storage unavailable');
          fail('verification');
        }
      }
      if (previousRaw != null) {
        try {
          const prior = JSON.parse(previousRaw) as Archive;
          if (prior.version !== 10) fail('verification');
          if (prior.legacyChecksum !== sourceChecksum) fail('changed');
          const before = unpackFinanceState<T>(checkedPayload(prior));
          const after = normalize(before);
          const candidate = archive(after);
          const decoded = unpackFinanceState<T>(candidate.payload);
          if (stableJson(after) !== stableJson(decoded) || !verify(before, decoded)) fail('verification');
          if (storage.getItem(LEGACY_KEY) !== original || storage.getItem(PREVIOUS_FINANCE_KEY) !== previousRaw ||
              storage.getItem(FINANCE_KEY) !== null) fail('changed');
          try { writeActive(storage, candidate); } catch (error) { failWrite(error); }
          report(null);
          return { version: FINANCE_SCHEMA, state: after };
        } catch {
          if (blocked) throw new Error('finance storage unavailable');
          fail('verification');
        }
      }
      if (!original) { report(null); return null; }

      let legacy: StorageValue<unknown>;
      let prepared: T;
      let candidate: Archive;
      try {
        legacy = JSON.parse(original) as StorageValue<unknown>;
        const version = legacy.version ?? 0;
        if (!Number.isInteger(version) || version < 0 || version >= FINANCE_SCHEMA) fail('other-version');
        const before = prepare(legacy.state, version);
        prepared = normalize(before);
        candidate = archive(prepared);
        const decoded = unpackFinanceState<T>(candidate.payload);
        if (stableJson(prepared) !== stableJson(decoded) || !verify(before, decoded)) fail('verification');
      } catch {
        if (blocked) throw new Error('finance storage unavailable');
        return fail('verification');
      }

      // Фаза 1 закончена. Ниже записываем и проверяем точную копию, старый ключ остаётся доступен старой PWA.
      if (storage.getItem(LEGACY_KEY) !== original || storage.getItem(PREVIOUS_FINANCE_KEY) !== previousRaw || storage.getItem(FINANCE_KEY) !== null) fail('changed');
      let savedBackup: string | null = null;
      try {
        const backup = storage.getItem(MIGRATION_BACKUP_KEY);
        if (backup == null) {
          const record: Backup = { version: legacy.version ?? 0, createdAt: new Date().toISOString(), payload: original, checksum: sourceChecksum! };
          try { savedBackup = writeRecord(storage, MIGRATION_BACKUP_KEY, record).raw; } catch (error) { failWrite(error); }
        } else {
          if (checkedPayload(JSON.parse(backup) as Backup) !== original) fail('changed');
          savedBackup = backup;
        }
        if (!readMigrationBackup(storage)) fail('verification');
      } catch {
        if (blocked) throw new Error('finance storage unavailable');
        return fail('verification');
      }

      // Фаза 2. Единственная атомарная запись указывает на новое состояние.
      if (storage.getItem(LEGACY_KEY) !== original || storage.getItem(PREVIOUS_FINANCE_KEY) !== previousRaw || storage.getItem(FINANCE_KEY) !== null) fail('changed');
      try {
        writeActive(storage, candidate);
      } catch (error) {
        if (!isQuotaError(error) || savedBackup == null) return failWrite(error);
        // A failed earlier migration may already have written a large, uncompressed backup.
        try {
          const backup = JSON.parse(savedBackup) as Backup;
          const compact = backup.encoding ? null : compressedRecord(backup, savedBackup);
          if (!compact) return failWrite(error);
          if (storage.getItem(LEGACY_KEY) !== original || storage.getItem(PREVIOUS_FINANCE_KEY) !== previousRaw ||
              storage.getItem(FINANCE_KEY) !== null || storage.getItem(MIGRATION_BACKUP_KEY) !== savedBackup) fail('changed');
          verifiedWrite(storage, MIGRATION_BACKUP_KEY, compact);
          writeActive(storage, candidate, true);
        } catch (retryError) {
          if (blocked) throw retryError;
          failWrite(retryError);
        }
      }
      report(null);
      return { version: FINANCE_SCHEMA, state: prepared };
    },
    setItem(_key, value) {
      if (blocked) return false;
      try {
        const storage = storageOrFail();
        const record = archive(value.state);
        if (storage.getItem(LEGACY_KEY) !== sourceRaw || storage.getItem(PREVIOUS_FINANCE_KEY) !== previousRaw || storage.getItem(FINANCE_KEY) !== activeRaw) {
          blocked = true;
          report('changed');
          return false;
        }
        writeActive(storage, record);
      } catch (error) {
        if (blocked) throw error;
        failWrite(error);
      }
      return true;
    },
    removeItem() {
      storageOrFail().removeItem(FINANCE_KEY);
      activeRaw = null;
      return true;
    },
  };
}

type FinancePersistOptions<S, D> = Pick<PersistOptions<S, D, boolean>, 'name' | 'version' | 'skipHydration' | 'storage' | 'merge'> & {
  partialize: (state: S) => D;
};

export class FinanceRevisionConflict extends Error {}

export type FinanceCommand<S, T> = (state: S, mutate: StoreApi<S>['setState'], read: () => S) => T;

export interface FinanceRuntime<S> {
  load?: () => Promise<void>;
  draft?: () => S | undefined;
  execute?: <T>(action: FinanceCommand<S, T>, policy: 'current' | 'rebase') => Promise<T>;
}

interface LiveOptions<S, D> {
  database: ReturnType<typeof createLiveFinance>;
  runtime: FinanceRuntime<S>;
  legacy: () => string;
  seed: () => D | null;
  changed: () => void;
}

/** Verified read of the older keys using an overlay, so migration never writes to or deletes its source. */
export function readLegacyFinance<T extends WithSnapshots>(source: Storage, prepare: (data: unknown, version: number) => T,
  verify: (before: T, after: T) => boolean, normalize: (state: T) => T, allowChanged = false) {
  const values = new Map<string, string | null>();
  let localProblem: FinanceStorageProblem | null = null;
  const storage = createFinanceStorage(() => ({
    getItem: key => values.has(key) ? values.get(key)! : source.getItem(key),
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.set(key, null); },
  }), prepare, verify, normalize, issue => { localProblem = issue; });
  const result = storage.getItem(FINANCE_KEY) as StorageValue<T> | null;
  if (localProblem && (!allowChanged || localProblem !== 'changed') || result && typeof result.state !== 'object') {
    throw new Error('legacy finance profile failed verification');
  }
  return result?.state ?? null;
}

function encodeLive(state: WithSnapshots) {
  const payload = packFinanceState(state);
  return JSON.stringify({ payload, checksum: digest(payload), version: FINANCE_SCHEMA });
}

function decodeLive<D extends WithSnapshots>(raw: string) {
  const record = JSON.parse(raw) as Archive;
  if (record.version !== FINANCE_SCHEMA) throw new Error('unsupported live finance schema');
  return unpackFinanceState<D>(checkedPayload(record));
}

/** Zustand hydrates the verified profile. Every command saves before exposing a new state to subscribers. */
export function persistFinance<S extends object, D extends WithSnapshots>(initialize: StateCreator<S>, options: FinancePersistOptions<S, D>, live?: LiveOptions<S, D>) {
  const { storage } = options;
  if (!storage) return persist(initialize, options);
  // Hydration uses its own verified migration writes. Zustand's post-publish write is redundant.
  const readOptions = { ...options, storage: { ...storage, setItem: () => true } };
  return persist<S, [], [], D>((publish, read, api) => {
    let draft: S | undefined;
    let openedRevision: number | undefined;
    const merge = (archive: string | null) => {
      const current = read();
      if (!archive) return current;
      const state = decodeLive<D>(archive);
      return options.merge ? options.merge(state, current) : { ...current, ...state };
    };
    const install = (record: LiveProfile) => {
      if (openedRevision !== undefined && openedRevision >= record.revision) return;
      const next = merge(record.archive);
      openedRevision = record.revision;
      if (next !== read()) publish(next, true);
    };
    const failure = (error: unknown) => {
      if (!migrationProblem()) updateProblem(isQuotaError(error) ? 'quota' : 'storage');
      throw error;
    };
    const commit = (change: S | Partial<S> | ((state: S) => S | Partial<S>), replace?: boolean) => {
      if (live && !draft) throw new Error('finance command requires a transaction');
      const before = draft ?? read();
      const patch = typeof change === 'function' ? (change as (state: S) => S | Partial<S>)(before) : change;
      if (patch === before || (!replace && Object.keys(patch).every(key => Object.is(patch[key as keyof S], before[key as keyof S])))) return;
      const next = replace ? patch as S : { ...before, ...patch };
      if (draft) { draft = next; return; }
      if (!storage.setItem(options.name, { state: options.partialize(next), version: options.version })) {
        throw new Error('finance storage unavailable');
      }
      publish(next, true);
    };
    api.setState = commit;
    if (live) {
      live.runtime.draft = () => draft;
      live.runtime.load = async () => {
        try {
          const record = await live.database.transact(before => {
            if (before) return { result: before };
            const legacy = live.legacy();
            const source = live.seed();
            if (legacy !== live.legacy()) throw new FinanceRevisionConflict();
            const initial = { legacy, revision: 0, archive: source ? encodeLive(source) : null };
            return { result: initial, save: initial };
          });
          install(record);
          updateProblem(record.legacy === live.legacy() ? null : 'legacy-conflict');
        } catch (error) { failure(error); }
      };
      live.runtime.execute = async <T>(action: FinanceCommand<S, T>, policy: 'current' | 'rebase') => {
        const expected = openedRevision;
        type Outcome = { record: LiveProfile; kind: 'legacy' | 'conflict' } | { record: LiveProfile; kind: 'ok'; value: T; wrote: boolean };
        let outcome: Outcome;
        try {
          outcome = await live.database.transact<Outcome>(before => {
            if (!before || expected === undefined) throw new Error('active finance profile is unavailable');
            if (before.legacy !== live.legacy()) return { result: { record: before, kind: 'legacy' } as const };
            if (policy === 'current' && before.revision !== expected) return { result: { record: before, kind: 'conflict' } as const };
            const prior = before.revision === openedRevision ? read() : merge(before.archive);
            draft = prior;
            try {
              const value = action(prior, commit as StoreApi<S>['setState'], () => draft ?? read());
              if (value && typeof value === 'object' && 'then' in value) throw new Error('finance command must be synchronous');
              if (draft === prior) return { result: { record: before, kind: 'ok', value, wrote: false } as const };
              const archive = encodeLive(options.partialize(draft));
              if (before.legacy !== live.legacy()) return { result: { record: before, kind: 'legacy' } as const };
              const record = { ...before, revision: before.revision + 1, archive };
              return { result: { record, kind: 'ok', value, wrote: true } as const, save: record };
            } finally { draft = undefined; }
          });
        } catch (error) { return failure(error); }
        install(outcome.record);
        try { if (outcome.kind === 'legacy' || outcome.record.legacy !== live.legacy()) updateProblem('legacy-conflict'); }
        catch { updateProblem('storage'); }
        if (outcome.kind !== 'ok') throw new FinanceRevisionConflict();
        if (outcome.wrote) {
          try { live.changed(); } catch { /* Reload and revision checks still work without broadcasting. */ }
        }
        return outcome.value;
      };
    }
    return initialize(commit, () => draft ?? read(), api);
  }, readOptions);
}
