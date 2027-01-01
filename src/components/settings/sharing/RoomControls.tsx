import { Clock3, Image as ImageIcon, QrCode } from 'lucide-react';
import type { BroadcastHost } from '../../../broadcast/host';
import { translate } from '../../../localization';
import type { RoomRosterAction, RoomSnapshot } from '../../../sharedRoomProtocol';
import { BroadcastReset } from '../BroadcastReset';
import { SettingsRow } from '../SettingsRow';
import { SettingsToggle } from '../SettingsToggle';

type RoomControlsProps = {
  sharing: boolean;
  broadcast: BroadcastHost | null;
  snapshot: RoomSnapshot;
  locked: boolean;
  onRosterAction: (action: RoomRosterAction) => void;
  showPhotos: boolean;
  onShowPhotos: (enabled: boolean) => void;
  shareUrl: string | null;
  copiedUrl: string | null;
  onCopyShareLink: () => void;
};

export function RoomControls({
  sharing,
  broadcast,
  snapshot,
  locked,
  onRosterAction,
  showPhotos,
  onShowPhotos,
  shareUrl,
  copiedUrl,
  onCopyShareLink,
}: RoomControlsProps) {
  return (
    <div className={sharing ? 'settings-sharing-status' : undefined}>
      {!sharing && broadcast ? (
        <BroadcastReset snapshot={snapshot} locked={locked} onRosterAction={onRosterAction} />
      ) : null}
      {snapshot.mode === 'both' ? (
        <p className="settings-sharing-help">
          {translate('Sharing and broadcasting use one roster. Turning one off keeps accepted entries.')}
        </p>
      ) : null}
      {sharing ? (
        <SettingsToggle
          id="qr-entries"
          icon={QrCode}
          label={translate('QR and code entries')}
          checked={snapshot.joinsOpen}
          disabled={locked}
          onChange={(enabled) => onRosterAction(enabled ? 'open-qr' : 'close-qr')}
        />
      ) : null}
      <SettingsRow
        className="sharing-policy"
        icon={Clock3}
        htmlFor="round-entry-policy"
        label={translate('During a round')}
      >
        <select
          id="round-entry-policy"
          aria-describedby="round-entry-help"
          value={snapshot.roundEntryPolicy}
          disabled={locked}
          onChange={(e) => onRosterAction(e.currentTarget.value === 'pause' ? 'pause' : 'next')}
        >
          <option value="next">{translate('Enter the next round')}</option>
          <option value="pause">{translate('Pause entries')}</option>
        </select>
      </SettingsRow>
      <p id="round-entry-help" className="settings-sharing-help">
        {translate(
          snapshot.mode === 'sharing'
            ? snapshot.roundEntryPolicy === 'pause'
              ? 'New entries pause until the round ends or is cancelled.'
              : 'Late arrivals can watch and enter the next round.'
            : snapshot.roundEntryPolicy === 'pause'
              ? 'Entries pause until the round ends or is cancelled. Donations can still be made, but earn no marbles.'
              : 'New entries and bonus marbles apply from the next round.'
        )}
      </p>
      <SettingsToggle
        id="show-member-photos"
        icon={ImageIcon}
        label={translate('Show participant photos on this screen')}
        checked={showPhotos}
        onChange={onShowPhotos}
      />
      {shareUrl ? (
        <div className="settings-sharing-actions">
          <a className="btn" href={shareUrl} target="_blank" rel="noopener noreferrer">
            {translate('Open participant page')}
          </a>
          <button type="button" onClick={onCopyShareLink}>
            {translate(copiedUrl === shareUrl ? 'Copied' : 'Copy share link')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
