import { Share2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { translate } from '../../localization';
import { createRoomJoinUrl, type SharedRoomConnectionStatus } from '../../sharedRoomClient';
import { connectionLabel } from '../sharedRoomLabels';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';

export type SharingSettingsProps = {
  disabled?: boolean;
  active: boolean;
  creating: boolean;
  roomCode: string | null;
  connectionStatus: SharedRoomConnectionStatus;
  participantCount: number;
  error: string | null;
  onEnabled: (enabled: boolean) => void;
  onJoinRoom: (roomCode: string) => void;
};

export function SharingSettings({
  disabled = false,
  active,
  creating,
  roomCode: hostRoomCode,
  connectionStatus,
  participantCount,
  error,
  onEnabled,
  onJoinRoom,
}: SharingSettingsProps) {
  const [joinRoomCode, setJoinRoomCode] = useState('');
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const shareUrl = hostRoomCode ? createRoomJoinUrl(hostRoomCode) : null;

  const handleJoin = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = joinRoomCode.replace(/\s+/g, '').toUpperCase();
    if (!normalized) return;
    onJoinRoom(normalized);
  };

  const handleCopyShareLink = async () => {
    if (!shareUrl) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(shareUrl);
      setCopiedUrl(shareUrl);
    } catch {
      window.prompt(translate('Copy this share link'), shareUrl);
    }
  };

  return (
    <div className="settings-sharing">
      <SettingsRow
        className="settings-row-sharing"
        htmlFor="chkSharedRoom"
        label={<span>{translate('Shared room')}</span>}
        icon={Share2}
      >
        <SettingsToggle
          id="chkSharedRoom"
          label={<span>{translate('Enabled')}</span>}
          checked={active}
          disabled={disabled || creating}
          onChange={onEnabled}
          className="settings-sharing-enabled"
        />
      </SettingsRow>
      {creating ? (
        <p className="settings-sharing-help">{translate('Creating room…')}</p>
      ) : active ? (
        <div className="settings-sharing-status">
          <div>
            <span>{translate('Status')}</span>: {connectionLabel(connectionStatus)}
          </div>
          <div>
            <span>{translate('Participants')}</span>: {participantCount}
          </div>
          {shareUrl ? (
            <div className="settings-sharing-actions">
              <a href={shareUrl} target="_blank" rel="noopener noreferrer">
                {translate('Open participant page')}
              </a>
              <button type="button" onClick={() => void handleCopyShareLink()}>
                {translate(copiedUrl === shareUrl ? 'Copied' : 'Copy share link')}
              </button>
            </div>
          ) : null}
          <p className="settings-sharing-help">
            {translate('The QR code and entry code are shown in the top-right corner.')}
          </p>
        </div>
      ) : (
        <>
          <p className="settings-sharing-help">{translate('Host a shared roulette with a QR code or entry code.')}</p>
          <form className="settings-sharing-join" onSubmit={handleJoin}>
            <label htmlFor="inSharedRoomCode">{translate('Join a room')}</label>
            <div className="settings-sharing-join-controls">
              <input
                id="inSharedRoomCode"
                value={joinRoomCode}
                maxLength={16}
                autoComplete="off"
                spellCheck={false}
                placeholder={translate('Entry code')}
                disabled={disabled || creating}
                onChange={(event) => setJoinRoomCode(event.currentTarget.value)}
              />
              <button type="submit" disabled={disabled || creating || !joinRoomCode.trim()}>
                {translate('Join')}
              </button>
            </div>
          </form>
        </>
      )}
      {error ? <p className="shared-room-error settings-sharing-error">{translate(error)}</p> : null}
    </div>
  );
}
