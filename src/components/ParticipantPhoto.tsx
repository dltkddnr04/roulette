import { ImagePlus, Trash2, UserRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { translate } from '../localization';
import { isSupportedParticipantPhoto, prepareParticipantPhoto, prepareWinnerPhoto } from '../prepareAvatar';
import { isWinnerAvatar } from '../roomAvatar';

type Props = {
  disabled: boolean;
  onChange: (avatar: string | undefined, preparing: boolean, winnerAvatar?: string) => void;
};

export function ParticipantPhoto({ disabled, onChange }: Props) {
  const [avatar, setAvatar] = useState<string>();
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(
    () => () => {
      generation.current++;
    },
    []
  );

  const clear = () => {
    generation.current++;
    setAvatar(undefined);
    setPreparing(false);
    setError(undefined);
    onChange(undefined, false);
    if (input.current) input.current.value = '';
  };

  const select = async (file: File) => {
    const current = ++generation.current;
    setAvatar(undefined);
    setError(undefined);
    setPreparing(false);
    onChange(undefined, false);
    if (!isSupportedParticipantPhoto(file)) {
      setError('Use a JPEG, PNG, or WebP image up to 10 MB.');
      return;
    }
    setPreparing(true);
    onChange(undefined, true);
    try {
      const result = await prepareParticipantPhoto(file);
      if (generation.current !== current) return;
      let winnerAvatar: string | undefined;
      try {
        const blob = await prepareWinnerPhoto(file);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let index = 0; index < bytes.length; index += 8192)
          binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
        const candidate = `data:image/jpeg;base64,${btoa(binary)}`;
        if (isWinnerAvatar(candidate)) winnerAvatar = candidate;
      } catch {
        // A winner image is optional. Keep the validated room photo.
      }
      if (generation.current !== current) return;
      setAvatar(result);
      onChange(result, false, winnerAvatar);
    } catch {
      if (generation.current !== current) return;
      setError('Could not read this photo. Choose another or join without one.');
      onChange(undefined, false);
    } finally {
      if (generation.current === current) setPreparing(false);
    }
  };

  return (
    <div className="participant-photo">
      <span className="participant-photo-title">{translate('Participant photo (optional)')}</span>
      <div className="participant-photo-controls">
        <div className="participant-photo-preview" aria-hidden="true">
          {avatar ? <img src={avatar} alt="" /> : <UserRound size={22} />}
        </div>
        <div className="participant-photo-actions">
          <label className="btn participant-photo-picker" htmlFor="participant-photo">
            <ImagePlus size={16} aria-hidden="true" />
            {translate(avatar || preparing ? 'Change photo' : 'Choose photo')}
            <input
              ref={input}
              id="participant-photo"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              disabled={disabled}
              aria-describedby="participant-photo-help"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void select(file);
              }}
            />
          </label>
          {avatar || preparing || error ? (
            <button type="button" className="participant-photo-remove" disabled={disabled} onClick={clear}>
              <Trash2 size={16} aria-hidden="true" />
              {translate('Remove photo')}
            </button>
          ) : null}
        </div>
      </div>
      <p id="participant-photo-help">{translate('Photo may appear on the shared screen and in recordings.')}</p>
      {preparing ? <output className="participant-photo-status">{translate('Preparing photo…')}</output> : null}
      {error ? <p role="alert">{translate(error)}</p> : null}
    </div>
  );
}
