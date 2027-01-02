import { type FormEvent, useState } from 'react';
import { translate } from '../localization';
import {
  createRoomPlaybackUrl,
  getRoomCodeFromLocation,
  getStoredGuestSession,
  normalizeRoomCode,
  SharedRoomClient,
} from '../sharedRoomClient';
import { isValidRoomCode, isValidRoomDisplayName, normalizeRoomDisplayName } from '../sharedRoomProtocol';
import { LanguagePicker, useLocale } from './LanguagePicker';
import { ParticipantPhoto } from './ParticipantPhoto';

export function ParticipantStartPage() {
  useLocale();
  const [roomCode, setRoomCode] = useState(() => getRoomCodeFromLocation() ?? '');
  const [displayName, setDisplayName] = useState('');
  const [joining, setJoining] = useState(false);
  const [photo, setPhoto] = useState<string>();
  const [winnerPhoto, setWinnerPhoto] = useState<string>();
  const [preparingPhoto, setPreparingPhoto] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (joining || preparingPhoto) return;

    const normalizedRoomCode = normalizeRoomCode(roomCode);
    if (!isValidRoomCode(normalizedRoomCode)) {
      setError('Enter a valid room code');
      return;
    }

    const normalizedName = normalizeRoomDisplayName(displayName);
    if (!isValidRoomDisplayName(normalizedName)) {
      setError('Enter a valid participant name');
      return;
    }

    setJoining(true);
    setError(null);
    const client = SharedRoomClient.forGuest(normalizedRoomCode);
    try {
      await client.join(normalizedName, photo, winnerPhoto);
      if (getStoredGuestSession(normalizedRoomCode)?.participantId !== client.currentParticipantId) {
        client.leave();
        throw new Error('Enable session storage to join a room.');
      }
      // Guest disconnect intentionally preserves the room-local resume session;
      // the playback page creates a fresh client from that session.
      client.disconnect();
      window.location.replace(createRoomPlaybackUrl(normalizedRoomCode));
    } catch (joinError) {
      client.disconnect();
      setJoining(false);
      setError(joinError instanceof Error ? joinError.message : 'Could not join the shared room');
    }
  };

  return (
    <main className="participant-start-page">
      <section className="participant-start-card" aria-labelledby="participant-start-title">
        <h1 id="participant-start-title">Marble Roulette</h1>
        <p className="participant-start-description">{translate('Join the shared roulette')}</p>
        <form onSubmit={(event) => void handleSubmit(event)}>
          <label htmlFor="participant-room-code">{translate('Entry code')}</label>
          <input
            id="participant-room-code"
            value={roomCode}
            maxLength={16}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            inputMode="text"
            onChange={(event) => setRoomCode(event.currentTarget.value)}
            disabled={joining}
          />

          <label htmlFor="participant-display-name">{translate('Your name')}</label>
          <input
            id="participant-display-name"
            value={displayName}
            maxLength={128}
            autoComplete="name"
            onChange={(event) => setDisplayName(event.currentTarget.value)}
            disabled={joining}
          />

          <ParticipantPhoto
            disabled={joining}
            onChange={(avatar, preparing, winnerAvatar) => {
              setPhoto(avatar);
              setWinnerPhoto(winnerAvatar);
              setPreparingPhoto(preparing);
            }}
          />

          <button type="submit" disabled={joining || preparingPhoto}>
            {translate(joining ? 'Joining…' : 'Join')}
          </button>
        </form>
        {error ? (
          <p className="participant-start-error" role="alert">
            {translate(error)}
          </p>
        ) : null}
        <div className="participant-start-language">
          <LanguagePicker />
        </div>
      </section>
    </main>
  );
}
