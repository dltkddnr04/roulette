/** Run synchronous IndexedDB work under one transaction. Results are published
 * only after commit. Exceptions in request callbacks abort the entire change. */
export interface TransactionScope<T> {
  store(name: string): IDBObjectStore;
  onSuccess<R>(request: IDBRequest<R>, callback: (result: R) => void): void;
  result(value: T): void;
}

export function runTransaction<T>(
  database: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  operation: (scope: TransactionScope<T>) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = database.transaction(stores, mode);
    } catch (error) {
      reject(error);
      return;
    }
    let value: T;
    let failure: unknown;
    let failed = false;
    const abort = (error: unknown) => {
      failed = true;
      failure = error;
      try {
        transaction.abort();
      } catch {
        reject(error);
      }
    };
    transaction.oncomplete = () => (failed ? reject(failure) : resolve(value));
    transaction.onerror = () =>
      reject(failed ? failure : (transaction.error ?? new Error('Fairness storage transaction failed')));
    transaction.onabort = () =>
      reject(failed ? failure : (transaction.error ?? new Error('Fairness storage transaction aborted')));
    const scope: TransactionScope<T> = {
      store: (name) => transaction.objectStore(name),
      onSuccess(request, callback) {
        request.onsuccess = () => {
          try {
            callback(request.result);
          } catch (error) {
            abort(error);
          }
        };
      },
      result: (result) => {
        value = result;
      },
    };
    try {
      operation(scope);
    } catch (error) {
      abort(error);
    }
  });
}
