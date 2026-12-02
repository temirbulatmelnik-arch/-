export interface LiveProfile {
  revision: number;
  archive: string | null;
  legacy: string;
}

const DATABASE = 'kurs-finance-live';
const STORE = 'profile';
const KEY = 'active';

/** IndexedDB serializes overlapping read-write transactions even across browser processes. */
export function createLiveFinance(factory: IDBFactory) {
  let connection: Promise<IDBDatabase> | undefined;
  const open = () => connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error ?? new Error('finance database could not open'));
    request.onblocked = () => reject(new Error('finance database is blocked'));
    request.onsuccess = () => {
      const database = request.result;
      const clear = () => { database.close(); connection = undefined; };
      database.onversionchange = clear;
      database.onclose = clear;
      resolve(database);
    };
  }).catch(error => { connection = undefined; throw error; });

  async function transact<T>(work: (before: LiveProfile | undefined) => { result: T; save?: LiveProfile }): Promise<T> {
    const database = await open();
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try { tx = database.transaction(STORE, 'readwrite', { durability: 'strict' }); }
      catch (error) {
        if (!(error instanceof TypeError)) { reject(error); return; }
        tx = database.transaction(STORE, 'readwrite');
      }
      let result: T;
      let problem: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(problem ?? tx.error ?? new Error('finance transaction aborted'));
      const store = tx.objectStore(STORE);
      const lookup = store.get(KEY);
      lookup.onsuccess = () => {
        try {
          const before = lookup.result as LiveProfile | undefined;
          if (before !== undefined && (!before || !Number.isSafeInteger(before.revision) || before.revision < 0 ||
              typeof before.legacy !== 'string' || before.archive !== null && typeof before.archive !== 'string')) {
            throw new Error('invalid active finance profile');
          }
          const next = work(before);
          result = next.result;
          if (next.save) store.put(next.save, KEY);
        } catch (error) {
          problem = error;
          tx.abort();
        }
      };
    });
  }
  return { transact };
}
