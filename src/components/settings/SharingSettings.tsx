import { Share2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import type { BroadcastHost } from '../../broadcast/host';
import { translate } from '../../localization';
import { createRoomJoinUrl, type SharedRoomConnectionStatus } from '../../sharedRoomClient';
import { type RoomRosterAction, type RoomSnapshot, roomMarbles } from '../../sharedRoomProtocol';
import { connectionLabel } from '../sharedRoomLabels';
import { BroadcastSettings } from './BroadcastSettings';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';

export type SharingSettingsProps = {
  disabled?: boolean;
  active: boolean;
  creating: boolean;
  roomCode: string | null;
  connectionStatus: SharedRoomConnectionStatus;
  snapshot: RoomSnapshot | null;
  broadcast: BroadcastHost | null;
  locked: boolean;
  onRosterAction: (action: RoomRosterAction) => void;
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
  snapshot,
  broadcast,
  locked,
  onRosterAction,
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
          <div className="sharing-counts">
            <span>{connectionLabel(connectionStatus)}</span>
            <span>
              {translate('People {people} · Marbles {count}', {
                people: snapshot?.participants.length ?? 0,
                count: roomMarbles(snapshot?.participants ?? []),
              })}
            </span>
          </div>
          {snapshot && broadcast ? (
            <>
              <label className="sharing-qr-option">
                <input
                  type="checkbox"
                  id="qr-entries"
                  checked={snapshot.joinsOpen}
                  disabled={locked}
                  onChange={(e) => onRosterAction(e.currentTarget.checked ? 'open-qr' : 'close-qr')}
                />
                {translate('QR and code entries')}
              </label>
              <label className="sharing-policy">
                {translate('During a round')}
                <select
                  id="round-entry-policy"
                  value={snapshot.roundEntryPolicy}
                  disabled={locked}
                  onChange={(e) => onRosterAction(e.currentTarget.value === 'pause' ? 'pause' : 'next')}
                >
                  <option value="next">{translate('Enter the next round')}</option>
                  <option value="pause">{translate('Pause entries')}</option>
                </select>
              </label>
              <p className="settings-sharing-help">
                {translate(
                  snapshot.roundEntryPolicy === 'pause'
                    ? 'Entries pause until the round ends or is cancelled. Donations can still be made, but earn no marbles.'
                    : 'New entries and bonus marbles apply from the next round.'
                )}
              </p>
              <BroadcastSettings host={broadcast} snapshot={snapshot} locked={locked} />
            </>
          ) : null}
          {shareUrl && snapshot?.joinsOpen ? (
            <div className="settings-sharing-actions">
              <a href={shareUrl} target="_blank" rel="noopener noreferrer">
                {translate('Open participant page')}
              </a>
              <button type="button" onClick={() => void handleCopyShareLink()}>
                {translate(copiedUrl === shareUrl ? 'Copied' : 'Copy share link')}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <p className="settings-sharing-help">
            {translate('Create a multiplayer room for QR, chat and donation entries.')}
          </p>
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
