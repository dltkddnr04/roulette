import { translate } from '../../localization';
import type { BrandingSettingsProps } from './BrandingSettings';
import { BrandingSettings } from './BrandingSettings';
import { EnvironmentSettings, type EnvironmentSettingsProps } from './EnvironmentSettings';
import type { FairnessSettingsProps } from './FairnessSettings';
import { FairnessSettings } from './FairnessSettings';
import type { GeneralSettingsProps } from './GeneralSettings';
import { GeneralSettings } from './GeneralSettings';
import { type SettingsTabDefinition, SettingsTabs } from './SettingsTabs';
import type { SharingSettingsProps } from './SharingSettings';
import { SharingSettings } from './SharingSettings';

export type SettingsPanelProps = {
  collapsed: boolean;
  onToggle: () => void;
  onTabChange: (id: string) => void;
  generalSettings: GeneralSettingsProps;
  environmentSettings: EnvironmentSettingsProps;
  brandingSettings: BrandingSettingsProps;
  fairnessSettings: FairnessSettingsProps;
  sharingSettings: SharingSettingsProps;
};

export function SettingsPanel({
  collapsed,
  onToggle,
  onTabChange,
  generalSettings,
  environmentSettings,
  brandingSettings,
  fairnessSettings,
  sharingSettings,
}: SettingsPanelProps) {
  const tabs: readonly SettingsTabDefinition[] = [
    {
      id: 'general',
      label: 'General',
      content: <GeneralSettings {...generalSettings} />,
    },
    {
      id: 'environment',
      label: 'Preferences',
      content: <EnvironmentSettings {...environmentSettings} />,
    },
    {
      id: 'fairness',
      label: 'Fairness',
      content: <FairnessSettings {...fairnessSettings} />,
    },
    {
      id: 'sharing',
      label: 'Sharing',
      content: <SharingSettings {...sharingSettings} source="sharing" />,
    },
    {
      id: 'broadcast',
      label: 'Broadcast',
      content: <SharingSettings {...sharingSettings} source="broadcast" />,
    },
    {
      id: 'branding',
      label: 'Branding',
      content: <BrandingSettings {...brandingSettings} />,
    },
  ];

  return (
    <div className="settings-panel">
      <button
        type="button"
        className="btn-toggle-settings"
        aria-expanded={!collapsed}
        aria-controls="settings-tab-content"
        onClick={onToggle}
      >
        <span>{translate('Settings')}</span>
        <i className="toggle-arrow" aria-hidden="true">
          {collapsed ? '▲' : '▼'}
        </i>
      </button>
      <div id="settings-tab-content" className={`settings-collapsible${collapsed ? ' collapsed' : ''}`}>
        <SettingsTabs tabs={tabs} id="settings-tabs" defaultTabId="general" onTabChange={onTabChange} />
      </div>
    </div>
  );
}
