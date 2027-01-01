import type { Platform } from '../platforms';
import type { BroadcastBindings } from './authorization';

export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
const name = (source: Platform, secure: boolean) => `${secure ? '__Host-' : ''}mr_saved_${source}`;

export function readSavedCookie(request: Request, source: Platform, secure: boolean): string | undefined {
  const prefix = `${name(source, secure)}=`;
  const values = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .filter((part) => part.startsWith(prefix));
  if (values?.length !== 1) return;
  const value = values[0].slice(prefix.length);
  return /^[\w-]{43}$/.test(value) ? value : undefined;
}

export function savedCookie(source: Platform, secure: boolean, value = '') {
  return `${name(source, secure)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? REMEMBER_SECONDS : 0}${secure ? '; Secure' : ''}`;
}

export async function vaultFor(env: BroadcastBindings, source: Platform, secret: string) {
  if (!env.BROADCAST_VAULT || !/^[\w-]{43}$/.test(secret)) throw new Error('No saved login');
  const input = new TextEncoder().encode(`roulette:link:v1:${source}:${secret}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return env.BROADCAST_VAULT.getByName(Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join(''));
}
