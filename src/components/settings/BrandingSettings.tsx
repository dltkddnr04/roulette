import { Image as ImageIcon } from 'lucide-react';
import type { ChangeEvent } from 'react';
import { translate } from '../../localization';
import type { SponsorState } from '../../sponsorStore';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';

export type BrandingSettingsProps = {
  state: SponsorState | null;
  onUpload: (event: ChangeEvent<HTMLInputElement>) => void;
  onSelect: (assetId: string | null) => void;
  onEnabled: (enabled: boolean) => void;
  onDelete: () => void;
};

export function BrandingSettings({ state, onUpload, onSelect, onEnabled, onDelete }: BrandingSettingsProps) {
  return (
    <div className="settings-branding">
      <SettingsRow
        className="settings-row-sponsors"
        htmlFor="chkSponsorsEnabled"
        label={<span>{translate('Branding & Sponsors')}</span>}
        icon={ImageIcon}
      >
        <SettingsToggle
          id="chkSponsorsEnabled"
          label={<span>{translate('Enabled')}</span>}
          checked={state?.enabled ?? false}
          disabled={!state}
          onChange={onEnabled}
          className="settings-sponsor-enabled"
        />
      </SettingsRow>
      <div className="settings-sponsor-controls">
        <SettingsRow
          className="settings-row-sponsor-asset"
          label={<span>{translate('Asset')}</span>}
          htmlFor="inSponsorFiles"
        >
          <input type="file" id="inSponsorFiles" accept="image/*" multiple onChange={onUpload} />
        </SettingsRow>
        <SettingsRow label={<span>{translate('Sponsor')}</span>} htmlFor="sltSponsor">
          <select
            id="sltSponsor"
            value={state?.selectedAssetId ?? ''}
            onChange={(event) => onSelect(event.currentTarget.value || null)}
          >
            <option value="">{translate('No sponsor selected')}</option>
            {state?.assets.map((asset) => (
              <option key={asset.id} value={asset.id}>
                {asset.name}
              </option>
            ))}
          </select>
        </SettingsRow>
        <div className="settings-sponsor-actions">
          <button type="button" id="btnDeleteSponsor" disabled={!state?.selectedAssetId} onClick={onDelete}>
            {translate('Delete selected')}
          </button>
        </div>
      </div>
    </div>
  );
}
