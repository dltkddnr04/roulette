import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { hashSecret } from '../../server/credentials';
import { isPlatform, type Platform, platformIds } from '../platforms';
import { field } from './http';

const TTL = 12 * 60 * 60 * 1000;
const LIMIT = 64;
const PREFIX = 'broadcast:transient:v1:';
const encoder = new TextEncoder();

type Sealed = {
  expires: number;
  revision: string;
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
};

function validSecret(secret: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(secret);
}

async function address(secret: string, source: Platform): Promise<string> {
  if (!validSecret(secret) || !isPlatform(source)) throw new Error('Grant unavailable');
  return `${PREFIX}${source}:${await hashSecret(`roulette:transient:address:v1:${secret}`)}`;
}

async function keyFor(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`roulette:transient:key:v1:${secret}`));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function associatedData(key: string, record: Pick<Sealed, 'expires' | 'revision'>): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${key}:${record.expires}:${record.revision}`);
}

/** Temporary room-local grants. The random browser proof is never stored. */
export class TransientGrants {
  #tail: Promise<void> = Promise.resolve();

  constructor(
    private storage: DurableObjectStorage,
    private roomExpiresAt = Number.POSITIVE_INFINITY
  ) {}

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  put(secret: string, source: Platform, value: string): Promise<void> {
    return this.#serial(async () => {
      if (!field(value)) throw new Error('Grant unavailable');
      const key = await address(secret, source);
      const record = {
        expires: Math.min(Date.now() + TTL, this.roomExpiresAt),
        revision: crypto.randomUUID(),
        iv: crypto.getRandomValues(new Uint8Array(12)).buffer,
      };
      if (record.expires <= Date.now()) throw new Error('Grant unavailable');
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: record.iv, additionalData: associatedData(key, record) },
        await keyFor(secret),
        encoder.encode(value)
      );
      await this.storage.transaction(async (txn) => {
        const records = await txn.list<Sealed>({ prefix: `${PREFIX}${source}:` });
        const now = Date.now();
        if (record.expires <= now) throw new Error('Grant unavailable');
        for (const [id, entry] of records) {
          if (entry.expires <= now) {
            await txn.delete(id);
            records.delete(id);
          }
        }
        records.delete(key);
        if (records.size >= LIMIT) {
          const oldest = [...records].sort((a, b) => a[1].expires - b[1].expires)[0];
          await txn.delete(oldest[0]);
        }
        await txn.put(key, { ...record, ciphertext });
      });
    });
  }

  get(secret: string, source: Platform): Promise<string> {
    return this.#serial(async () => {
      const key = await address(secret, source);
      const record = await this.storage.get<Sealed>(key);
      if (!record) throw new Error('Grant unavailable');
      if (record.expires <= Date.now()) {
        await this.#deleteRevision(key, record.revision);
        throw new Error('Grant unavailable');
      }
      try {
        const plaintext = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: record.iv, additionalData: associatedData(key, record) },
          await keyFor(secret),
          record.ciphertext
        );
        if (record.expires <= Date.now()) {
          await this.#deleteRevision(key, record.revision);
          throw new Error('Grant unavailable');
        }
        return new TextDecoder().decode(plaintext);
      } catch {
        throw new Error('Grant unavailable');
      }
    });
  }

  async #deleteRevision(key: string, revision: string): Promise<void> {
    await this.storage.transaction(async (txn) => {
      const current = await txn.get<Sealed>(key);
      if (current?.revision === revision) await txn.delete(key);
    });
  }

  delete(secret: string): Promise<void> {
    return this.#serial(async () => {
      const keys = await Promise.all(platformIds.map((source) => address(secret, source)));
      const records = await this.storage.get<Sealed>(keys);
      for (const [key, record] of records) await this.#deleteRevision(key, record.revision);
    });
  }

  /** Called by the room's alarm when it wakes. */
  purgeExpired(): Promise<void> {
    return this.#serial(async () => {
      const records = await this.storage.list<Sealed>({ prefix: PREFIX });
      for (const [key, record] of records)
        if (record.expires <= Date.now()) await this.#deleteRevision(key, record.revision);
    });
  }

  /** Called when the room expires or is permanently closed. */
  clear(): Promise<void> {
    return this.#serial(async () => {
      await this.storage.transaction(async (txn) => {
        const records = await txn.list({ prefix: PREFIX });
        const keys = [...records.keys()];
        for (let offset = 0; offset < keys.length; offset += LIMIT)
          await txn.delete(keys.slice(offset, offset + LIMIT));
      });
    });
  }
}
