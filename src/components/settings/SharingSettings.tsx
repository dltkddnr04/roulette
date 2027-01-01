import { Radio, Share2 } from 'lucide-react';
import { type FormEvent, useState, useSyncExternalStore } from 'react';
import type { BroadcastHost } from '../../broadcast/host';
import { translate } from '../../localization';
import { createRoomJoinUrl, type SharedRoomConnectionStatus } from '../../sharedRoomClient';
import {
  hasRoomSource,
  type RoomMode,
  type RoomRosterAction,
  type RoomSnapshot,
  type RoomSource,
} from '../../sharedRoomProtocol';
import { connectionLabel } from '../sharedRoomLabels';
import { BroadcastReset } from './BroadcastReset';
import { BroadcastSettings } from './BroadcastSettings';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';

export type SharingSettingsProps = {
  disabled?: boolean;
  pendingMode: RoomMode | null;
  creating: boolean;
  roomCode: string | null;
  connectionStatus: SharedRoomConnectionStatus;
  snapshot: RoomSnapshot | null;
  broadcast: BroadcastHost | null;
  locked: boolean;
  showPhotos: boolean;
  onShowPhotos: (enabled: boolean) => void;
  onRosterAction: (action: RoomRosterAction) => void;
  error: string | null;
  onEnabled: (source: RoomSource, enabled: boolean) => void;
  onStop: () => void;
  onJoinRoom: (roomCode: string) => void;
};

function PausedBroadcast({
  host,
  onDisconnect,
  disabled,
}: {
  host: BroadcastHost;
  onDisconnect: () => void;
  disabled: boolean;
}) {
  useSyncExternalStore(host.subscribe, host.snapshot);
  if (!host.hasSessions()) return null;
  return (
    <div className="settings-sharing-actions paused-broadcast">
      <span>{translate('Logins are kept in this tab. Chat and donations are paused.')}</span>
      <button type="button" disabled={disabled} onClick={onDisconnect}>
        {translate('Disconnect all platforms')}
      </button>
    </div>
  );
}

export function SharingSettings({
  disabled = false,
  source,
  pendingMode,
  creating,
  roomCode: hostRoomCode,
  connectionStatus,
  snapshot,
  broadcast,
  locked,
  showPhotos,
  onShowPhotos,
  onRosterAction,
  error,
  onEnabled,
  onStop,
  onJoinRoom,
}: SharingSettingsProps & { source: RoomSource }) {
  const [joinRoomCode, setJoinRoomCode] = useState('');
  const [integrationsOpen, setIntegrationsOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const sharing = source === 'sharing';
  const active = hasRoomSource(snapshot?.mode, source);
  const toggleId = sharing ? 'chkSharedRoom' : 'chkBroadcast';
  const shareUrl = sharing && active && hostRoomCode && snapshot?.joinsOpen ? createRoomJoinUrl(hostRoomCode) : null;
  const unavailable = !!hostRoomCode && (!snapshot || connectionStatus !== 'connected');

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
        htmlFor={toggleId}
        label={<span>{translate(sharing ? 'Shared room' : 'Broadcast mode')}</span>}
        icon={sharing ? Share2 : Radio}
      >
        <SettingsToggle
          id={toggleId}
          label={<span>{translate('Enabled')}</span>}
          checked={hasRoomSource(pendingMode ?? snapshot?.mode, source)}
          disabled={disabled || unavailable}
          onChange={(enabled) => {
            // Only an explicit start should open setup. Restoring a room or revisiting this tab should not.
            setIntegrationsOpen(!sharing && enabled && !broadcast?.hasSessions());
            onEnabled(source, enabled);
          }}
          className="settings-sharing-enabled"
        />
      </SettingsRow>
      {creating ? (
        <p className="settings-sharing-help">
          {translate(pendingMode === 'broadcast' ? 'Starting broadcast mode…' : 'Creating room…')}
        </p>
      ) : unavailable ? (
        <div className="settings-sharing-actions">
          <span>{connectionLabel(connectionStatus)}</span>
          <button type="button" onClick={onStop}>
            {translate('Leave room')}
          </button>
        </div>
      ) : active && snapshot ? (
        <div className="settings-sharing-status">
          {!sharing && broadcast ? (
            <>
              <BroadcastSettings
                host={broadcast}
                snapshot={snapshot}
                locked={locked}
                open={integrationsOpen}
                onOpenChange={setIntegrationsOpen}
              />
              <BroadcastReset snapshot={snapshot} locked={locked} onRosterAction={onRosterAction} />
            </>
          ) : null}
          {snapshot.mode === 'both' ? (
            <p className="settings-sharing-help">
              {translate('Sharing and broadcasting use one roster. Turning one off keeps accepted entries.')}
            </p>
          ) : null}
          {sharing ? (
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
          ) : null}
          <label className="sharing-policy">
            {translate('During a round')}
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
          </label>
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
          <label className="sharing-qr-option">
            <input
              type="checkbox"
              id="show-member-photos"
              checked={showPhotos}
              onChange={(event) => onShowPhotos(event.currentTarget.checked)}
            />
            {translate('Show participant photos on this screen')}
          </label>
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
        </div>
      ) : (
        <>
          <p className="settings-sharing-help">
            {translate(
              sharing
                ? hostRoomCode && snapshot?.mode !== 'standby'
                  ? 'Enable sharing to add QR and entry code participants to this broadcast.'
                  : 'Host a shared roulette with a QR code or entry code.'
                : hostRoomCode && snapshot?.mode !== 'standby'
                  ? 'Enable broadcasting to add chat and donations to this room.'
                  : 'Accept chat and donations without displaying a QR or entry code.'
            )}
          </p>
          {!sharing && broadcast ? (
            <PausedBroadcast
              host={broadcast}
              disabled={disabled}
              onDisconnect={() => (snapshot?.mode === 'standby' ? onStop() : broadcast.disconnectAll())}
            />
          ) : null}
          {sharing && (!hostRoomCode || snapshot?.mode === 'standby') ? (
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
          ) : null}
        </>
      )}
      {error ? <p className="shared-room-error settings-sharing-error">{translate(error)}</p> : null}
    </div>
  );
}
