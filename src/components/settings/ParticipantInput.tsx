import { Play, Shuffle } from 'lucide-react';
import { translate } from '../../localization';

export type ParticipantInputProps = {
  value: string;
  onChange: (value: string) => void;
  onBlur: () => void;
  onShuffle: () => void;
  onStart: () => void;
  readOnly?: boolean;
  startDisabled?: boolean;
  error?: string | null;
};

export function ParticipantInput({
  value,
  onChange,
  onBlur,
  onShuffle,
  onStart,
  readOnly = false,
  startDisabled = false,
  error,
}: ParticipantInputProps) {
  return (
    <div className="left">
      <h3>
        <label htmlFor="in_names">{translate('Enter names below')}</label>
      </h3>
      <textarea
        id="in_names"
        aria-invalid={Boolean(error)}
        aria-describedby={error ? 'participant-error' : undefined}
        placeholder={translate('Input names separated by commas or line feed here')}
        value={value}
        readOnly={readOnly}
        onChange={(event) => onChange(event.currentTarget.value)}
        onBlur={onBlur}
      />
      {error ? (
        <p id="participant-error" className="participant-error" aria-live="polite">
          {translate(error)}
        </p>
      ) : null}
      <div className="actions">
        <div className="sep"></div>
        <button id="btnShuffle" type="button" onClick={onShuffle} disabled={readOnly || !!error}>
          <Shuffle className="settings-icon" aria-hidden="true" />
          <span>{translate('Shuffle')}</span>
        </button>
        <button id="btnStart" type="button" onClick={onStart} disabled={startDisabled}>
          <Play className="settings-icon" aria-hidden="true" />
          <span>{translate('Start')}</span>
        </button>
      </div>
    </div>
  );
}
