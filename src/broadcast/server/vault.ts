import { DurableObject } from 'cloudflare:workers';
import type { Platform } from '../platforms';
import { type BroadcastBindings, type Credentials, GrantError } from './authorization';
import { field } from './http';
import { isOAuth, oauth } from './routes';
import { REMEMBER_SECONDS } from './saved';
import { alertboxUrl } from './toonation';

type Sealed = { expires: number; iv: ArrayBuffer; ciphertext: ArrayBuffer };
type SavedResult = { ok: true; grant: Credentials } | { ok: false; error: GrantError['reason'] };

const encoder = new TextEncoder();

async function keyFor(secret: string) {
  // The random browser proof is never written into the database. A different
  // domain is used for the storage address, which cannot be used as a key.
  const key = await crypto.subtle.digest('SHA-256', encoder.encode(`roulette:encryption:v1:${secret}`));
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function associatedData(source: Platform, expires: number) {
  return encoder.encode(`roulette:v1:${source}:${expires}`);
}

/** One private object per remembered platform login. Public HTTP routing
 * never exposes this class. Only a refresh grant or a validated alert URL
 * is sealed here. Access tokens, room data and host tokens stay out. */
export class BroadcastVault extends DurableObject<BroadcastBindings> {
  #tail: Promise<void> = Promise.resolve();

  // Two tabs must not redeem the same rotating refresh token concurrently.
  // Keep storage gates free while the provider is handling the exchange.
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  async #seal(secret: string, source: Platform, value: string, expires: number) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: associatedData(source, expires) },
      await keyFor(secret),
      encoder.encode(value)
    );
    await Promise.all([
      this.ctx.storage.put('grant', { expires, iv: iv.buffer, ciphertext }),
      this.ctx.storage.setAlarm(expires),
    ]);
  }

  async #erase() {
    // A failed deletion must still have its scheduled cleanup.
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }

  remember(secret: string, source: Platform, value: string): Promise<void> {
    return this.#serial(async () => {
      if (!field(value) || (!isOAuth(source) && alertboxUrl(value) !== value)) throw new Error('Invalid login');
      await this.#seal(secret, source, value, Date.now() + REMEMBER_SECONDS * 1000);
    });
  }

  redeem(secret: string, source: Platform): Promise<SavedResult> {
    return this.#serial<SavedResult>(async () => {
      const record = await this.ctx.storage.get<Sealed>('grant');
      if (!record || record.expires <= Date.now()) {
        if (record) await this.#erase();
        return { ok: false, error: 'auth' };
      }
      let value: string;
      try {
        const raw = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: record.iv, additionalData: associatedData(source, record.expires) },
          await keyFor(secret),
          record.ciphertext
        );
        value = new TextDecoder().decode(raw);
      } catch {
        return { ok: false, error: 'auth' };
      }
      if (!isOAuth(source)) {
        const overlay = alertboxUrl(value);
        return overlay ? { ok: true, grant: { clientId: '', accessToken: overlay } } : { ok: false, error: 'auth' };
      }
      try {
        const grant = await oauth[source].exchange(this.env, { refreshToken: value }, AbortSignal.timeout(13000));
        if (record.expires <= Date.now()) {
          await this.#erase();
          return { ok: false, error: 'auth' };
        }
        if (grant.refreshToken && grant.refreshToken !== value)
          await this.#seal(secret, source, grant.refreshToken, record.expires);
        return { ok: true, grant: { ...grant, refreshToken: grant.refreshToken ?? value } };
      } catch (error) {
        const reason = error instanceof GrantError ? error.reason : 'network';
        if (reason === 'auth' || reason === 'permission') await this.#erase();
        return { ok: false, error: reason };
      }
    });
  }

  async present() {
    const record = await this.ctx.storage.get<Sealed>('grant');
    return !!record && record.expires > Date.now();
  }

  forget() {
    return this.#serial(() => this.#erase());
  }

  async alarm() {
    await this.#serial(async () => {
      const record = await this.ctx.storage.get<Sealed>('grant');
      if (!record || record.expires <= Date.now()) await this.#erase();
      else await this.ctx.storage.setAlarm(record.expires);
    });
  }
}
