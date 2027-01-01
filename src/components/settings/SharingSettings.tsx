import { Radio, Share2 } from 'lucide-react';
import { useState } from 'react';
import type { BroadcastHost } from '../../broadcast/host';
import { translate } from '../../localization';
import { sourcePanel } from '../../room/client/sourceState';
import { createRoomJoinUrl, type SharedRoomConnectionStatus } from '../../sharedRoomClient';
import type { RoomMode, RoomRosterAction, RoomSnapshot, RoomSource } from '../../sharedRoomProtocol';
import { connectionLabel } from '../sharedRoomLabels';
import { BroadcastSettings } from './BroadcastSettings';
import { SettingsRow } from './SettingsRow';
import { SettingsToggle } from './SettingsToggle';
import { InactiveRoom } from './sharing/InactiveRoom';
import { RoomControls } from './sharing/RoomControls';
import { useSavedPlatforms } from './sharing/SavedPlatforms';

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
  onStop: (standbyHost?: BroadcastHost) => void;
  onJoinRoom: (roomCode: string) => void;
};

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
  const { sharing, waiting, active, starting, unavailable, checked, showIntegrations } = sourcePanel({
    source,
    mode: snapshot?.mode,
    pendingMode,
    restoredHost,
    connection: connectionStatus,
    hasHost: !!hostRoomCode,
  });
  const [saved, setSaved] = useSavedPlatforms(!sharing && !broadcast);
  const toggleId = sharing ? 'chkSharedRoom' : 'chkBroadcast';
  const shareUrl = sharing && active && hostRoomCode && snapshot?.joinsOpen ? createRoomJoinUrl(hostRoomCode) : null;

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
          checked={checked}
          disabled={disabled || unavailable}
          onChange={(enabled) => {
            setIntegrationsOpen(false);
            onEnabled(source, enabled);
          }}
          className="settings-sharing-enabled"
        />
      </SettingsRow>
      {showIntegrations ? (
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
          <button type="button" onClick={() => onStop()}>
            {translate('Leave room')}
          </button>
        </div>
      ) : active && snapshot ? (
        <RoomControls
          sharing={sharing}
          broadcast={broadcast}
          snapshot={snapshot}
          locked={locked}
          onRosterAction={onRosterAction}
          showPhotos={showPhotos}
          onShowPhotos={onShowPhotos}
          shareUrl={shareUrl}
          copiedUrl={copiedUrl}
          onCopyShareLink={() => void handleCopyShareLink()}
        />
      ) : (
        <InactiveRoom
          sharing={sharing}
          waiting={waiting}
          roomCode={hostRoomCode}
          snapshot={snapshot}
          broadcast={broadcast}
          disabled={disabled}
          creating={creating}
          onStop={onStop}
          onJoinRoom={onJoinRoom}
          saved={saved}
          setSaved={setSaved}
          joinRoomCode={joinRoomCode}
          setJoinRoomCode={setJoinRoomCode}
        />
      )}
      {error ? <p className="shared-room-error settings-sharing-error">{translate(error)}</p> : null}
    </div>
  );
}
