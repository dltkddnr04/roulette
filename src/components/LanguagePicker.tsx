import { useSyncExternalStore } from 'react';
import {
  getLanguagePreference,
  getLocaleRevision,
  setLanguagePreference,
  subscribeLocale,
  translate,
} from '../localization';

export function useLocale(): void {
  useSyncExternalStore(subscribeLocale, getLocaleRevision, getLocaleRevision);
}

export function LanguagePicker() {
  useLocale();
  return (
    <label className="language-picker">
      <span>{translate('Language')}</span>
      <select value={getLanguagePreference()} onChange={(event) => setLanguagePreference(event.currentTarget.value)}>
        <option value="auto">{translate('Auto')}</option>
        <option value="en" lang="en">
          English
        </option>
        <option value="ko" lang="ko">
          한국어
        </option>
        <option value="ja" lang="ja">
          日本語
        </option>
      </select>
    </label>
  );
}
