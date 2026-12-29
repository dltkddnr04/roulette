import { type TranslatedLanguages, Translations } from './data/languages';

let messages = new Map<string, string>(Object.entries(Translations.en));

export function translate(key: string): string {
  return messages.get(key) ?? key;
}

export function setLocale(language: string): void {
  const code = language.split('-')[0].toLowerCase();
  const locale: TranslatedLanguages = code === 'ko' ? 'ko' : 'en';
  messages = new Map(Object.entries(Translations[locale]));
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

export function initializeLocale(): void {
  setLocale(navigator.language);
}
