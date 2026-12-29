import { useEffect, useState } from 'react';
import { translate } from '../localization';
import { createRoomJoinUrl, type SharedRoomClient, type SharedRoomConnectionStatus } from '../sharedRoomClient';
import { entriesPaused, hasRoomSource, type RoomRoundStatus, type RoomSnapshot } from '../sharedRoomProtocol';
import { connectionLabel } from './sharedRoomLabels';

export type SharedRoomPanelProps = {
  client: SharedRoomClient | null;
  snapshot: RoomSnapshot | null;
  connectionStatus: SharedRoomConnectionStatus;
  roomCode: string | null;
  roundStatus: RoomRoundStatus | null;
  playbackActive: boolean;
  guestSessionState: SharedRoomGuestSessionState;
  error: string | null;
  onLeave: () => void;
};

export type SharedRoomGuestSessionState = 'restoring' | 'joined' | 'catching-up' | 'error';

function ConnectionLabel({ status }: { status: SharedRoomConnectionStatus }) {
  return <span className={`shared-room-status ${status}`}>{connectionLabel(status)}</span>;
}

function HostRoom({ client, roundStatus }: Pick<SharedRoomPanelProps, 'client' | 'roundStatus'>) {
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const playing = roundStatus === 'scheduled' || roundStatus === 'running';
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const compact = window.matchMedia(
      '(max-width: 750px) and (max-height: 825px), (max-width: 980px) and (max-height: 650px)'
    );
    const update = () => setExpanded(!playing && !compact.matches);
    update();
    compact.addEventListener('change', update);
    return () => compact.removeEventListener('change', update);
  }, [playing]);
  const joinUrl = client ? createRoomJoinUrl(client.roomCode) : '';

  useEffect(() => {
    if (!joinUrl) {
      setQrUrl(null);
      return;
    }
    let cancelled = false;
    setQrUrl(null);
    void import('qrcode')
      .then(({ toDataURL }) =>
        toDataURL(joinUrl, {
          errorCorrectionLevel: 'M',
          margin: 3,
          width: 220,
          color: { dark: '#111111', light: '#ffffff' },
        })
      )
      .then((dataUrl) => {
        if (!cancelled) setQrUrl(dataUrl);
      })
      .catch((error) => {
        if (!cancelled) console.warn('Could not display room QR code', error);
      });
    return () => {
      cancelled = true;
    };
  }, [joinUrl]);

  return (
    <section
      className={`shared-room-host${expanded ? '' : ' compact'}`}
      aria-label={translate('Shared room join code')}
    >
      <div className="shared-room-qr-wrap" id="shared-room-qr" hidden={!expanded}>
        {qrUrl ? (
          <img src={qrUrl} width="220" height="220" alt={translate('Shared room join QR code')} />
        ) : (
          <span className="shared-room-qr-placeholder" aria-hidden="true" />
        )}
      </div>
      <div className="shared-room-invite">
        <code className="shared-room-code">{client?.roomCode}</code>
        <button
          type="button"
          className="shared-room-qr-toggle"
          aria-expanded={expanded}
          aria-controls="shared-room-qr"
          aria-label={translate(expanded ? 'Hide QR code' : 'Show QR code')}
          onClick={() => setExpanded((value) => !value)}
        >
          QR <span aria-hidden="true">{expanded ? '▲' : '▼'}</span>
        </button>
      </div>
    </section>
  );
}

export function SharedRoomPanel({
  client,
  snapshot,
  connectionStatus,
  roomCode,
  roundStatus,
  playbackActive,
  guestSessionState,
  error,
  onLeave,
}: SharedRoomPanelProps) {
  const guestRoomCode = roomCode ?? client?.roomCode ?? null;
  const isGuest = client?.role === 'guest' || guestRoomCode !== null;
  const joined = guestSessionState === 'joined' || guestSessionState === 'catching-up';
  const currentRoundStatus = roundStatus ?? snapshot?.scheduledRound?.status ?? null;

  if (client?.role === 'host') {
    // Never expose a private stream's room code, including while restoring a tab.
    if (!snapshot || !hasRoomSource(snapshot.mode, 'sharing')) return null;
    if (!snapshot.joinsOpen || entriesPaused(snapshot)) {
      return (
        <output className="shared-room-host compact shared-room-paused">
          {translate(entriesPaused(snapshot) ? 'Entries paused' : 'QR entries are closed.')}
        </output>
      );
    }
    return <HostRoom client={client} roundStatus={currentRoundStatus} />;
  }

  if (isGuest) {
    if (!joined) {
      return (
        <div className="shared-room-guest shared-room-lobby">
          <div className="shared-room-header">
            <strong>{translate('Shared room')}</strong>
            {client ? <ConnectionLabel status={connectionStatus} /> : null}
          </div>
          <p>
            {translate(
              guestSessionState === 'restoring'
                ? 'Restoring participant session…'
                : 'Participant session is not active.'
            )}
          </p>
          {error ? <p className="shared-room-error">{translate(error)}</p> : null}
          {guestRoomCode ? (
            <button type="button" onClick={onLeave}>
              {translate('Join this room')}
            </button>
          ) : null}
        </div>
      );
    }

    if (playbackActive) return null;

    return (
      <div className="shared-room-guest shared-room-lobby">
        <div className="shared-room-header">
          <strong>{translate('Shared room')}</strong>
          <ConnectionLabel status={connectionStatus} />
        </div>
        <p>
          <span>{translate('Joined as')}</span> {client?.currentDisplayName}
        </p>
        <p>
          {translate(
            guestSessionState === 'catching-up'
              ? 'Catching up…'
              : currentRoundStatus === 'scheduled'
                ? 'Starting…'
                : currentRoundStatus === 'running'
                  ? "Round in progress — you'll join the next round."
                  : 'Waiting for the host to start the next round.'
          )}
        </p>
        <p>
          <span>{translate('Participants')}</span>: {snapshot?.participants.length ?? 0}
        </p>
        <button type="button" onClick={onLeave}>
          {translate('Leave room')}
        </button>
        {error ? <p className="shared-room-error">{translate(error)}</p> : null}
      </div>
    );
  }

  return null;
}
