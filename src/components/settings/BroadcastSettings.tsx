import { Heart, MessageCircle, Radio, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { BroadcastHost } from '../../broadcast/host';
import { type Platform, platformIds, platforms } from '../../broadcast/platforms';
import { parseCommands } from '../../broadcast/rules';
import { active, type SessionStatus } from '../../broadcast/session';
import { translate as t } from '../../localization';
import { type RoomSnapshot, roomMarbles } from '../../sharedRoomProtocol';
import { SegmentedControl } from './SegmentedControl';
import { SettingsRow } from './SettingsRow';
import { SettingsTabs } from './SettingsTabs';
import { SettingsToggle } from './SettingsToggle';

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
  const [selected, select] = useState<string>('twitch');
  const [confirmClear, setConfirmClear] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const livePlatforms = platformIds.filter((key) => state.connections[key].status === 'live');
  const hasViewers = snapshot.participants.some((member) => member.source);
  const onTabChange = useCallback((next: string) => {
    select(next);
    setConfirmClear(false);
  }, []);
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
              className="broadcast settings-dialog"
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
              <div className="broadcast-content settings-panel">
                <SettingsTabs
                  id="broadcast-tabs"
                  label="Platform"
                  listClassName="broadcast-sources"
                  defaultTabId={selected}
                  onTabChange={onTabChange}
                  tabs={platformIds.map((id) => ({
                    id,
                    data: { 'data-provider': id },
                    label: (
                      <>
                        <span className={`source-dot ${state.connections[id].status}`} aria-hidden="true" />
                        {t(platforms[id].label)}
                        {state.connections[id].status === 'live' ? (
                          <span className="sr-only">{t('Connected')}</span>
                        ) : null}
                      </>
                    ),
                    content: <ProviderSettings id={id} host={host} state={state} snapshot={snapshot} locked={locked} />,
                  }))}
                />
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
                  {hasViewers ? (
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

function ProviderSettings({
  id,
  host,
  state,
  snapshot,
  locked,
}: Pick<Props, 'host' | 'snapshot' | 'locked'> & {
  id: Platform;
  state: ReturnType<BroadcastHost['snapshot']>;
}) {
  const overlay = useRef<HTMLInputElement>(null);
  const platform = platforms[id];
  const { rules, status } = state.connections[id];
  const members = snapshot.participants.filter((member) => member.source === id);
  const connected = active(status);
  const configured = state.available === null || state.available.includes(id);
  const canChat = status === 'live' && platform.chat;
  const canDonate = status === 'live' && platform.donation;
  const chatEnabled = canChat && rules.chat;
  const donationEnabled = canDonate && rules.donation;
  const commandsValid = !chatEnabled || parseCommands(state.commands).length > 0;
  const prefix = id.toUpperCase();

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (connected || !configured || locked) return;
        host.connect(id, overlay.current?.value.trim() ?? '');
        if (overlay.current) overlay.current.value = '';
      }}
    >
      <div className="settings-general-group">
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
            disabled={!connected && (locked || !configured)}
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
          <label className="broadcast-field broadcast-overlay">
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
            <small>{t('The server reads donation alerts from this URL while connected. The URL is not saved.')}</small>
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
      </div>
      <div className="settings-general-group broadcast-section">
        <SettingsToggle
          id="broadcast-chat"
          icon={MessageCircle}
          label={t('Chat entries')}
          checked={chatEnabled}
          disabled={!canChat}
          onChange={(chat) => host.configure(id, { chat })}
        />
        <div className="broadcast-field" aria-disabled={!chatEnabled}>
          <SettingsRow htmlFor="broadcast-commands" label={t('Join commands for all channels')}>
            <input
              id="broadcast-commands"
              type="text"
              value={state.commands}
              disabled={!chatEnabled}
              aria-invalid={!commandsValid}
              aria-describedby="broadcast-commands-help"
              spellCheck={false}
              maxLength={120}
              onChange={(e) => host.setCommands(e.currentTarget.value)}
            />
          </SettingsRow>
          <small id="broadcast-commands-help">
            {!platform.chat
              ? t('This platform only supports donation entries.')
              : commandsValid
                ? t('Separate commands with commas. One chat entry per account.')
                : t('Enter at least one command of up to 40 characters.')}
          </small>
        </div>
      </div>
      <div className="settings-general-group broadcast-section">
        <SettingsToggle
          id="broadcast-donation"
          icon={Heart}
          label={t('Donation entries')}
          checked={donationEnabled}
          disabled={!canDonate}
          onChange={(donation) => host.configure(id, { donation })}
        />
        <div className="broadcast-gifts" aria-disabled={!donationEnabled}>
          <SettingsRow className="broadcast-basis" label={t('Marble allocation')}>
            <SegmentedControl
              label={t('Marble allocation')}
              value={rules.multiply ? 'amount' : 'donation'}
              disabled={!donationEnabled}
              options={[
                { value: 'donation', label: t('Per donation') },
                { value: 'amount', label: t('By amount') },
              ]}
              onChange={(mode) => host.configure(id, { multiply: mode === 'amount' })}
            />
          </SettingsRow>
          <div className="broadcast-numbers">
            <AmountInput
              id="broadcast-step"
              disabled={!donationEnabled || !rules.multiply}
              label={`${t('Per marble')} (${t(platform.unit)})`}
              max={1000000000}
              value={rules.step}
              onCommit={(step) => host.configure(id, { step })}
            />
            <AmountInput
              id="broadcast-cap"
              disabled={!donationEnabled}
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
      </div>
      <p className="broadcast-summary">
        {t('Viewers {people} · Marbles {count}', { people: members.length, count: roomMarbles(members) })}
      </p>
    </form>
  );
}

// Keep the previous live rule until the host finishes editing. In particular,
// replacing "1000" with "2000" must not briefly grant a marble per unit.
function AmountInput({
  id,
  disabled,
  label,
  value,
  max,
  onCommit,
}: {
  id: string;
  disabled: boolean;
  label: string;
  value: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  return (
    <SettingsRow htmlFor={id} label={label}>
      <input
        id={id}
        disabled={disabled}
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
    </SettingsRow>
  );
}
