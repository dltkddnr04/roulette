import { Clock3, Image as ImageIcon, QrCode, Radio, Share2 } from 'lucide-react';
import { type FormEvent, useEffect, useState, useSyncExternalStore } from 'react';
import type { BroadcastHost } from '../../broadcast/host';
import { displayPlatforms, type Platform, platforms } from '../../broadcast/platforms';
import { forgetPlatform, onPlatformDisconnect, platformStatus } from '../../broadcast/remembered';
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
  restoredHost: boolean;
  locked: boolean;
  showPhotos: boolean;
  onShowPhotos: (enabled: boolean) => void;
  onRosterAction: (action: RoomRosterAction) => void;
  error: string | null;
  onEnabled: (source: RoomSource, enabled: boolean) => void;
  onStop: () => void;
  onJoinRoom: (roomCode: string) => void;
};

// Keep only the provider names from the preflight while the room starts.
// The host still checks the server before attempting to restore any link.
function useSavedPlatforms(enabled: boolean) {
  const [saved, setSaved] = useState<Platform[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    setSaved(null);
    const controller = new AbortController();
    const removed = new Set<Platform>();
    onPlatformDisconnect(controller.signal, (source) => {
      removed.add(source);
      setSaved((current) => current?.filter((id) => id !== source) ?? null);
    });
    void platformStatus(controller.signal).then(
      ({ saved }) => {
        if (!controller.signal.aborted)
          setSaved(displayPlatforms.filter((id) => saved.includes(id) && !removed.has(id)));
      },
      () => {}
    );
    return () => controller.abort();
  }, [enabled]);
  return [saved, setSaved] as const;
}

function SavedPlatforms({
  saved,
  onChange,
  disabled,
}: {
  saved: Platform[];
  onChange: (saved: Platform[]) => void;
  disabled: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!saved.length) return null;
  return (
    <div className="settings-sharing-actions saved-broadcast">
      <span>
        {failed
          ? translate('Could not remove the saved connection. Try again.')
          : translate('Saved on this browser · {platforms}', {
              platforms: saved.map((id) => translate(platforms[id].label)).join(', '),
            })}
      </span>
      <button
        type="button"
        disabled={disabled || busy}
        onClick={async () => {
          setBusy(true);
          const results = await Promise.all(saved.map(forgetPlatform));
          onChange(saved.filter((_, index) => !results[index]));
          setFailed(!results.every(Boolean));
          setBusy(false);
        }}
      >
        {translate('Disconnect all platforms')}
      </button>
    </div>
  );
}

function PausedBroadcast({
  host,
  onDisconnect,
  disabled,
}: {
  host: BroadcastHost;
  onDisconnect: () => void;
  disabled: boolean;
}) {
  const { connections } = useSyncExternalStore(host.subscribe, host.snapshot);
  useEffect(() => {
    void host.checkAvailable(true);
  }, [host]);
  const entries = Object.values(connections);
  const busy = entries.some((connection) => connection.forgetting);
  const failed = entries.some((connection) => connection.storageError === 'forget');
  if (!host.hasSessions() && !busy && !failed && !entries.some((connection) => connection.saved)) return null;
  return (
    <div className="settings-sharing-actions paused-broadcast">
      <span>
        {translate(
          failed
            ? 'Could not remove the saved connection. Try again.'
            : 'Chat and donation entries are paused. Turn broadcast mode on to reconnect.'
        )}
      </span>
      <button type="button" disabled={disabled || busy} onClick={onDisconnect}>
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
  restoredHost,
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
  const waiting = !sharing && restoredHost && hasRoomSource(snapshot?.mode, source);
  const active = !waiting && hasRoomSource(snapshot?.mode, source);
  const [saved, setSaved] = useSavedPlatforms(!sharing && !broadcast);
  const starting = !sharing && !active && hasRoomSource(pendingMode ?? undefined, 'broadcast');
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
          checked={!waiting && hasRoomSource(pendingMode ?? snapshot?.mode, source)}
          disabled={disabled || unavailable}
          onChange={(enabled) => {
            setIntegrationsOpen(false);
            onEnabled(source, enabled);
          }}
          className="settings-sharing-enabled"
        />
      </SettingsRow>
      {!sharing && (starting || (active && (!unavailable || connectionStatus === 'reconnecting'))) ? (
        <div className="settings-sharing-status">
          <BroadcastSettings
            host={broadcast}
            snapshot={snapshot}
            saved={saved}
            starting={starting || unavailable}
            locked={locked}
            open={integrationsOpen}
            onOpenChange={setIntegrationsOpen}
          />
        </div>
      ) : null}
      {starting ? null : creating ? (
        <p className="settings-sharing-help">{translate('Creating room…')}</p>
      ) : unavailable ? (
        <div className="settings-sharing-actions">
          <span>{connectionLabel(connectionStatus)}</span>
          <button type="button" onClick={onStop}>
            {translate('Leave room')}
          </button>
        </div>
      ) : active && snapshot ? (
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
                : waiting
                  ? 'The roster was restored. Turn on broadcast mode to receive new entries.'
                  : hostRoomCode && snapshot?.mode !== 'standby'
                    ? 'Enable broadcasting to add chat and donations to this room.'
                    : 'Accept chat and donations without displaying a QR or entry code.'
            )}
          </p>
          {waiting && snapshot?.mode === 'broadcast' ? (
            <div className="settings-sharing-actions">
              <button type="button" disabled={disabled} onClick={onStop}>
                {translate('Leave room')}
              </button>
            </div>
          ) : null}
          {!sharing && !broadcast ? (
            <SavedPlatforms saved={saved ?? []} onChange={setSaved} disabled={disabled || creating} />
          ) : null}
          {!sharing && broadcast ? (
            <PausedBroadcast
              host={broadcast}
              disabled={disabled}
              onDisconnect={async () => {
                if ((await broadcast.disconnectAll()) && snapshot?.mode === 'standby') onStop();
              }}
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
