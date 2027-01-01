import { Radio, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { BroadcastHost } from '../../broadcast/host';
import { type Platform, platformIds, platforms } from '../../broadcast/platforms';
import { parseCommands } from '../../broadcast/rules';
import { active, type SessionStatus } from '../../broadcast/session';
import { translate as t } from '../../localization';
import { type RoomSnapshot, roomMarbles } from '../../sharedRoomProtocol';

const labels: Record<SessionStatus, string> = {
  idle: 'Disconnected',
  authorizing: 'Waiting for login…',
  connecting: 'Connecting…',
  live: 'Connected',
  retrying: 'Reconnecting…',
  auth: 'Log in again to reconnect.',
  network: 'Connection failed. Try again.',
  permission: 'Permission denied. Check the selected permissions.',
  unavailable: 'The provider is unavailable.',
  ended: 'The stream has ended.',
  overlay: 'Check the integrated alert box URL.',
  popup: 'Allow pop-ups to log in.',
  busy: 'Finish or cancel the login in the other tab first.',
  unconfigured: 'App setup required',
  limited: 'Too many connection attempts. Try again in a minute.',
  cancelled: 'Disconnected',
};

type Props = {
  host: BroadcastHost;
  snapshot: RoomSnapshot;
  locked: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function BroadcastSettings({ host, snapshot, locked, open, onOpenChange }: Props) {
  const state = useSyncExternalStore(host.subscribe, host.snapshot);
  const [id, select] = useState<Platform>('twitch');
  const [confirmClear, setConfirmClear] = useState(false);
  const overlay = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const platform = platforms[id];
  const { rules, status } = state.connections[id];
  const livePlatforms = platformIds.filter((key) => state.connections[key].status === 'live');
  const streamers = snapshot.participants.filter((p) => p.source);
  const members = streamers.filter((p) => p.source === id);
  const connected = active(status);
  const configured = state.available === null || state.available.includes(id);
  const commandsValid = !rules.chat || parseCommands(state.commands).length > 0;
  const canConnect = configured && commandsValid && (rules.chat || rules.donation);
  const prefix = id.toUpperCase();
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    void host.checkAvailable();
  }, [host, open]);

  return (
    <>
      <button type="button" className="broadcast-open" onClick={() => onOpenChange(true)} aria-haspopup="dialog">
        <Radio size={16} aria-hidden="true" />
        {t('Stream integrations')}
        {livePlatforms.map((key) => (
          <span className="broadcast-platform" key={key}>
            {t(platforms[key].label)}
          </span>
        ))}
      </button>
      {state.limited > 0 && !open ? (
        <output className="settings-sharing-help">{t('Check missed or capped entries.')}</output>
      ) : null}
      {open
        ? createPortal(
            <dialog
              className="broadcast"
              ref={dialog}
              aria-labelledby="broadcast-heading"
              onClose={() => {
                onOpenChange(false);
                setConfirmClear(false);
              }}
            >
              <header>
                <h2 id="broadcast-heading">
                  <Radio size={21} aria-hidden="true" />
                  {t('Stream integrations')}
                </h2>
                <button
                  type="button"
                  className="broadcast-x"
                  aria-label={t('Close')}
                  onClick={() => dialog.current?.close()}
                >
                  <X size={19} aria-hidden="true" />
                </button>
              </header>
              <div className="broadcast-content">
                <fieldset className="broadcast-sources" aria-label={t('Platform')}>
                  {platformIds.map((key) => (
                    <button
                      type="button"
                      data-provider={key}
                      key={key}
                      aria-pressed={key === id}
                      onClick={() => {
                        select(key);
                        setConfirmClear(false);
                      }}
                    >
                      <span className={`source-dot ${state.connections[key].status}`} />
                      {t(platforms[key].label)}
                      {state.connections[key].status === 'live' ? (
                        <span className="sr-only">{t('Connected')}</span>
                      ) : null}
                    </button>
                  ))}
                </fieldset>
                <form
                  key={id}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (connected || !canConnect || locked) return;
                    host.connect(id, overlay.current?.value.trim() ?? '');
                    if (overlay.current) overlay.current.value = '';
                  }}
                >
                  <div className="broadcast-connection">
                    <div>
                      <strong>{t(platform.label)}</strong>
                      <output className={status === 'live' ? 'broadcast-live' : ''}>
                        {t(configured ? labels[status] : 'App setup required')}
                      </output>
                    </div>
                    <button
                      type={connected ? 'button' : 'submit'}
                      onClick={
                        connected
                          ? (event) => {
                              event.preventDefault();
                              host.disconnect(id);
                            }
                          : undefined
                      }
                      className={connected ? 'broadcast-stop' : 'broadcast-connect'}
                      disabled={!connected && (locked || !canConnect)}
                    >
                      {t(
                        connected
                          ? status === 'live'
                            ? 'Disconnect'
                            : 'Cancel'
                          : platform.auth === 'oauth'
                            ? 'Connect account'
                            : 'Connect'
                      )}
                    </button>
                  </div>
                  {platform.auth === 'overlay' && !connected ? (
                    <label className="broadcast-field">
                      {t('Integrated alert box URL')}
                      <input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        required
                        maxLength={1024}
                        placeholder="https://toon.at/widget/alertbox/…"
                        ref={overlay}
                      />
                      <small>
                        {t('The server reads donation alerts from this URL while connected. The URL is not saved.')}
                      </small>
                    </label>
                  ) : null}
                  {!configured && platform.auth === 'oauth' ? (
                    <details className="broadcast-setup">
                      <summary>{t('Server setup and callback URL')}</summary>
                      <p>{t('The operator must register the app and set the Worker secrets.')}</p>
                      <code>
                        {prefix}_CLIENT_ID{platform.publicClient ? '' : ` · ${prefix}_CLIENT_SECRET`}
                      </code>
                      <code>
                        {window.location.origin}/api/broadcast/{id}/callback
                      </code>
                    </details>
                  ) : null}
                  {platform.chat ? (
                    <div className="broadcast-features">
                      <label>
                        <input
                          type="checkbox"
                          checked={rules.chat}
                          disabled={connected}
                          onChange={(e) => host.configure(id, { chat: e.currentTarget.checked })}
                        />
                        {t('Chat entries')}
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={rules.donation}
                          disabled={connected}
                          onChange={(e) => host.configure(id, { donation: e.currentTarget.checked })}
                        />
                        {t('Donation entries')}
                      </label>
                    </div>
                  ) : null}
                  {rules.chat ? (
                    <label className="broadcast-field">
                      {t('Join commands for all channels')}
                      <input
                        type="text"
                        value={state.commands}
                        aria-invalid={!commandsValid}
                        spellCheck={false}
                        maxLength={120}
                        onChange={(e) => host.setCommands(e.currentTarget.value)}
                      />
                      <small>{t('Separate commands with commas. One chat entry per account.')}</small>
                    </label>
                  ) : null}
                  {rules.donation ? (
                    <div className="broadcast-gifts">
                      <label>
                        <input
                          type="checkbox"
                          checked={rules.multiply}
                          onChange={(e) => host.configure(id, { multiply: e.currentTarget.checked })}
                        />
                        {t('Scale marbles by amount')}
                      </label>
                      <div className="broadcast-numbers">
                        {rules.multiply ? (
                          <AmountInput
                            label={`${t('Per marble')} (${t(platform.unit)})`}
                            max={1000000000}
                            value={rules.step}
                            onCommit={(step) => host.configure(id, { step })}
                          />
                        ) : null}
                        <AmountInput
                          label={t('Donation marbles per account')}
                          max={1000}
                          value={rules.cap}
                          onCommit={(cap) => host.configure(id, { cap })}
                        />
                      </div>
                      <small>
                        {rules.multiply
                          ? t('Every {step} {unit} adds one marble. Remainders are discarded per donation.', {
                              step: rules.step.toLocaleString(),
                              unit: t(platform.unit),
                            })
                          : t('One marble per donation ({unit}).', { unit: t(platform.unit) })}
                      </small>
                    </div>
                  ) : null}
                  <p className="broadcast-summary">
                    {t('Viewers {people} · Marbles {count}', { people: members.length, count: roomMarbles(members) })}
                  </p>
                </form>
                {state.limited > 0 ? (
                  <div className="broadcast-warning" role="alert">
                    {t(state.failed ? 'Some entries could not be confirmed.' : 'Some entries reached a marble limit.')}
                    <button type="button" onClick={() => host.dismiss()}>
                      {t('Dismiss')}
                    </button>
                  </div>
                ) : null}
                <footer>
                  <small>{t('Keep the host tab open. Closing this panel keeps connections live.')}</small>
                  {streamers.length > 0 ? (
                    <button
                      type="button"
                      disabled={locked}
                      className="broadcast-reset"
                      onClick={() => {
                        if (confirmClear) host.clear(snapshot.revision);
                        setConfirmClear(!confirmClear);
                      }}
                    >
                      {t(confirmClear ? 'Confirm removing all stream entries' : 'Clear stream entries')}
                    </button>
                  ) : null}
                </footer>
              </div>
            </dialog>,
            document.body
          )
        : null}
    </>
  );
}

// Keep the previous live rule until the host finishes editing. In particular,
// replacing "1000" with "2000" must not briefly grant a marble per unit.
function AmountInput({
  label,
  value,
  max,
  onCommit,
}: {
  label: string;
  value: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        min={1}
        max={max}
        inputMode="numeric"
        enterKeyHint="done"
        defaultValue={value}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
        onBlur={(event) => {
          const input = event.currentTarget;
          const next = input.validity.valid && Number.isSafeInteger(input.valueAsNumber) ? input.valueAsNumber : value;
          input.value = String(next);
          if (value !== next) onCommit(next);
        }}
      />
    </label>
  );
}
