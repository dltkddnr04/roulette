import { type TranslatedLanguages, Translations } from './data/languages';
import { readLocalStorage, writeLocalStorage } from './utils/storage';

export type LanguagePreference = TranslatedLanguages | 'auto';
export const LANGUAGE_PREFERENCE_KEY = 'mbr_language';

let locale: TranslatedLanguages = 'en';
let messages = new Map<string, string>(Object.entries(Translations.en));
let preference: LanguagePreference = 'auto';
let revision = 0;
let listening = false;
const listeners = new Set<() => void>();

function isLocale(value: string | null): value is TranslatedLanguages {
  return value === 'en' || value === 'ko' || value === 'ja';
}

function parsePreference(value: string | null): LanguagePreference {
  return isLocale(value) ? value : 'auto';
}

function browserLocale(): TranslatedLanguages {
  if (typeof navigator === 'undefined') return 'en';
  for (const language of [...(navigator.languages ?? []), navigator.language]) {
    const code = language?.split('-')[0].toLowerCase() ?? null;
    if (isLocale(code)) return code;
  }
  return 'en';
}

function applyLocale(next: TranslatedLanguages, forceNotify = false): void {
  const changed = locale !== next;
  if (changed) messages = new Map(Object.entries(Translations[next]));
  locale = next;
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  if (changed || forceNotify) {
    revision++;
    for (const listener of listeners) listener();
  }
}

export function translate(key: string, values?: Record<string, string | number>): string {
  const text = messages.get(key) ?? key;
  if (!values) return text;
  return text.replace(
    /\{(\w+)\}/g,
    (placeholder, name) => Object.getOwnPropertyDescriptor(values, name)?.value ?? placeholder
  );
}

export function setLocale(language: string): void {
  const code = language.split('-')[0].toLowerCase();
  applyLocale(isLocale(code) ? code : 'en');
}

export function getLocale(): TranslatedLanguages {
  return locale;
}

export function getLanguagePreference(): LanguagePreference {
  return preference;
}

function applyPreference(next: LanguagePreference): void {
  const changed = preference !== next;
  preference = next;
  applyLocale(next === 'auto' ? browserLocale() : next, changed);
}

export function setLanguagePreference(value: string): void {
  const next = parsePreference(value);
  writeLocalStorage(LANGUAGE_PREFERENCE_KEY, next);
  applyPreference(next);
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getLocaleRevision(): number {
  return revision;
}

export function initializeLocale(): void {
  applyPreference(parsePreference(readLocalStorage(LANGUAGE_PREFERENCE_KEY)));
  if (typeof window !== 'undefined' && !listening) {
    listening = true;
    window.addEventListener('languagechange', () => {
      if (preference === 'auto') applyLocale(browserLocale());
    });
    window.addEventListener('storage', (event) => {
      if (event.key !== LANGUAGE_PREFERENCE_KEY && event.key !== null) return;
      applyPreference(parsePreference(readLocalStorage(LANGUAGE_PREFERENCE_KEY)));
    });
  }
}
