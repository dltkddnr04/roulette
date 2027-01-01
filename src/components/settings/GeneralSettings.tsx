import { Camera, Map as MapIcon, Sparkles } from 'lucide-react';
import { translate } from '../../localization';
import type { Roulette } from '../../roulette';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';
import type { WinnerSettingsProps } from './WinnerSettings';
import { WinnerSettings } from './WinnerSettings';

export type GeneralSettingsProps = {
  disabled?: boolean;
  maps: ReturnType<Roulette['getMaps']>;
  mapIndex: number;
  onMapChange: (index: number) => void;
  autoRecording: boolean;
  onAutoRecordingChange: (value: boolean) => void;
  useSkills: boolean;
  onSkillsChange: (value: boolean) => void;
  winnerSettings: WinnerSettingsProps;
};

export function GeneralSettings({
  disabled = false,
  maps,
  mapIndex,
  onMapChange,
  autoRecording,
  onAutoRecordingChange,
  useSkills,
  onSkillsChange,
  winnerSettings,
}: GeneralSettingsProps) {
  return (
    <div className="settings-general">
      <div className="settings-general-list">
        <div className="settings-general-group settings-general-group-winner">
          <WinnerSettings {...winnerSettings} disabled={disabled} />
        </div>
        <div className="settings-general-group settings-general-group-map">
          <SettingsRow label={<span>{translate('Map')}</span>} htmlFor="sltMap" icon={MapIcon}>
            <select
              id="sltMap"
              value={mapIndex}
              disabled={disabled}
              onChange={(event) => onMapChange(Number(event.currentTarget.value))}
            >
              {maps.map((map) => (
                <option key={map.index} value={map.index}>
                  {translate(map.title)}
                </option>
              ))}
            </select>
          </SettingsRow>
        </div>
        <div className="settings-general-group settings-general-group-toggles">
          <SettingsToggle
            id="chkAutoRecording"
            label={<span>{translate('Recording')}</span>}
            icon={Camera}
            checked={autoRecording}
            disabled={disabled}
            onChange={onAutoRecordingChange}
          />
          <SettingsToggle
            id="chkSkill"
            label={<span>{translate('Using skills')}</span>}
            icon={Sparkles}
            checked={useSkills}
            disabled={disabled}
            onChange={onSkillsChange}
          />
        </div>
      </div>
    </div>
  );
}
