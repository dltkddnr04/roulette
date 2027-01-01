/** Share an open connection until it closes or an upgrade is requested.
 * Schema migrations and transactions stay with each store. */
export class IndexedDatabase {
  private opening: Promise<IDBDatabase> | null = null;
  private connection: IDBDatabase | null = null;

  constructor(
    private readonly name: string,
    private readonly version: number,
    private readonly label: string,
    private readonly upgrade: (database: IDBDatabase) => void
  ) {}

  close() {
    const connection = this.connection;
    this.opening = null;
    this.connection = null;
    connection?.close();
  }

  open(): Promise<IDBDatabase> {
    if (this.opening) return this.opening;
    const unavailable = () => new Error(`${this.label} storage is unavailable`);
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(unavailable());
      const request = indexedDB.open(this.name, this.version);
      request.onupgradeneeded = () => this.upgrade(request.result);
      request.onblocked = () => {
        // The browser can still complete this request after we reject it.
        if (this.opening === pending) this.opening = null;
        reject(new Error(`${this.label} storage is blocked`));
      };
      request.onerror = () => reject(request.error ?? unavailable());
      request.onsuccess = () => {
        const database = request.result;
        if (this.opening !== pending) {
          database.close();
          reject(unavailable());
          return;
        }
        this.connection = database;
        const release = () => {
          if (this.connection === database) this.close();
        };
        database.onversionchange = release;
        database.onclose = release;
        resolve(database);
      };
    }).catch((error) => {
      if (this.opening === pending) this.opening = null;
      throw error;
    });
    this.opening = pending;
    return pending;
  }
}
