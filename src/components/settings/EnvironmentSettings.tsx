import { Bell, Gauge, Languages, Moon, Palette, Sun } from 'lucide-react';
import { translate } from '../../localization';
import { isRenderScale, type RenderScale } from '../../options';
import { LanguageSelect } from '../LanguagePicker';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';

export type EnvironmentSettingsProps = {
  disabled?: boolean;
  renderScale: RenderScale;
  onRenderScaleChange: (value: RenderScale) => void;
  darkMode: boolean;
  onDarkModeChange: (value: boolean) => void;
  notifications: boolean;
  onNotificationsChange: (enabled: boolean) => void;
};

export function EnvironmentSettings({
  disabled,
  renderScale,
  onRenderScaleChange,
  darkMode,
  onDarkModeChange,
  notifications,
  onNotificationsChange,
}: EnvironmentSettingsProps) {
  return (
    <div className="settings-general settings-environment">
      <div className="settings-general-list">
        <div className="settings-general-group settings-general-group-map">
          <SettingsRow label={<span>{translate('Render quality')}</span>} htmlFor="sltRenderScale" icon={Gauge}>
            <select
              id="sltRenderScale"
              disabled={disabled}
              value={renderScale}
              onChange={(event) => {
                const value = Number(event.currentTarget.value);
                if (isRenderScale(value)) onRenderScaleChange(value);
              }}
            >
              <option value="0.5">{translate('Performance')}</option>
              <option value="1">{translate('Native')}</option>
            </select>
          </SettingsRow>
          <SettingsRow icon={Languages} label={<span>{translate('Language')}</span>} htmlFor="sltLanguage">
            <LanguageSelect id="sltLanguage" />
          </SettingsRow>
        </div>
        <div className="settings-general-group settings-general-group-theme">
          <SettingsRow icon={Palette} label={<span>{translate('Theme')}</span>} htmlFor="chkDarkMode">
            <div className="theme">
              <Sun className="settings-icon" aria-hidden="true" />
              <input
                type="checkbox"
                id="chkDarkMode"
                disabled={disabled}
                checked={darkMode}
                aria-label={translate('Dark mode')}
                onChange={(event) => onDarkModeChange(event.currentTarget.checked)}
              />
              <Moon className="settings-icon" aria-hidden="true" />
            </div>
          </SettingsRow>
          <SettingsToggle
            id="chkNotifications"
            label={<span>{translate('Notifications')}</span>}
            icon={Bell}
            checked={notifications}
            onChange={onNotificationsChange}
          />
        </div>
      </div>
    </div>
  );
}
