import type { FormEvent } from 'react';
import type { Platform } from '../../../broadcast/platforms';
import { translate } from '../../../localization';
import type { SharingSettingsProps } from '../SharingSettings';
import { PausedBroadcast, SavedPlatforms } from './SavedPlatforms';

type InactiveRoomProps = Pick<
  SharingSettingsProps,
  'roomCode' | 'snapshot' | 'broadcast' | 'creating' | 'onStop' | 'onJoinRoom'
> & {
  disabled: boolean;
  sharing: boolean;
  waiting: boolean;
  saved: Platform[] | null;
  setSaved: (saved: Platform[]) => void;
  joinRoomCode: string;
  setJoinRoomCode: (code: string) => void;
};

export function InactiveRoom({
  sharing,
  waiting,
  roomCode,
  snapshot,
  broadcast,
  disabled,
  creating,
  onStop,
  onJoinRoom,
  saved,
  setSaved,
  joinRoomCode,
  setJoinRoomCode,
}: InactiveRoomProps) {
  const handleJoin = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = joinRoomCode.replace(/\s+/g, '').toUpperCase();
    if (normalized) onJoinRoom(normalized);
  };
  return (
    <>
      <p className="settings-sharing-help">
        {translate(
          sharing
            ? roomCode && snapshot?.mode !== 'standby'
              ? 'Enable sharing to add QR and entry code participants to this broadcast.'
              : 'Host a shared roulette with a QR code or entry code.'
            : waiting
              ? 'The roster was restored. Turn on broadcast mode to receive new entries.'
              : roomCode && snapshot?.mode !== 'standby'
                ? 'Enable broadcasting to add chat and donations to this room.'
                : 'Accept chat and donations without displaying a QR or entry code.'
        )}
      </p>
      {waiting && snapshot?.mode === 'broadcast' ? (
        <div className="settings-sharing-actions">
          <button type="button" disabled={disabled} onClick={() => onStop()}>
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
            if ((await broadcast.disconnectAll()) && snapshot?.mode === 'standby') onStop(broadcast);
          }}
        />
      ) : null}
      {sharing && (!roomCode || snapshot?.mode === 'standby') ? (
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
  );
}
