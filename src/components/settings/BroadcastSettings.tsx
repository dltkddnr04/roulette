import { Coins, Heart, MessageCircle, Radio, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { BroadcastHost } from '../../broadcast/host';
import {
  type DonationUnit,
  displayPlatforms,
  donationUnits,
  type Platform,
  platforms,
} from '../../broadcast/platforms';
import { readBadgeHints } from '../../broadcast/remembered';
import { parseCommands, validWonRate } from '../../broadcast/rules';
import { active, type SessionStatus } from '../../broadcast/session';
import { translate as t } from '../../localization';
import { type RoomSnapshot, roomMarbles } from '../../sharedRoomProtocol';
import { broadcastBadge } from './broadcastBadge';
import { SegmentedControl } from './SegmentedControl';
import { SettingsRow } from './SettingsRow';
import { SettingsTabs } from './SettingsTabs';
import { SettingsToggle } from './SettingsToggle';

const badges = displayPlatforms.map((id) => ({ id, style: broadcastBadge(platforms[id].badgeColor) }));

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

type ConnectedProps = {
  host: BroadcastHost;
  state: ReturnType<BroadcastHost['snapshot']>;
};

// The launch button stays mounted from the moment the switch is turned on,
// including while a new room is being created and has no host yet.
const noHost = { subscribe: () => () => {}, snapshot: () => null };

type BroadcastSettingsProps = {
  host: BroadcastHost | null;
  snapshot: RoomSnapshot | null;
  starting: boolean;
  saved: readonly Platform[] | null;
  locked: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function BroadcastSettings({
  host,
  snapshot,
  starting,
  saved,
  locked,
  open: manual,
  onOpenChange,
}: BroadcastSettingsProps) {
  const store = host ?? noHost;
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  const open = !starting && (manual || state?.setup);
  const restoring = starting || state?.activation !== 'ready';
  const [hints] = useState(readBadgeHints);
  const [selected, select] = useState<string>(displayPlatforms[0]);
  const [confirmClear, setConfirmClear] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = badges.filter(({ id }) => {
    const connection = state?.connections[id];
    if (connection?.forgetting) return false;
    if (connection && active(connection.status)) return true;
    return (
      restoring && (connection?.saved ?? (saved ?? hints).includes(id)) && (state?.available?.includes(id) ?? true)
    );
  });
  const waitingForNames = restoring && !visible.length;
  const hasViewers = snapshot?.participants.some((member) => member.source);
  const onTabChange = useCallback((next: string) => {
    select(next);
    setConfirmClear(false);
  }, []);
  useEffect(() => {
    if (!open || !host) return;
    dialog.current?.showModal();
    void host.checkAvailable();
  }, [host, open]);

  return (
    <>
      <button
        type="button"
        className="broadcast-open"
        disabled={restoring}
        onClick={() => onOpenChange(true)}
        aria-haspopup="dialog"
      >
        <Radio className={waitingForNames ? 'broadcast-connecting' : undefined} size={16} aria-hidden="true" />
        {t(waitingForNames ? (host ? 'Reconnecting…' : 'Starting broadcast mode…') : 'Stream integrations')}
        {visible.map(({ id, style }) => {
          const status = state?.connections[id].status;
          const pending = starting || status !== 'live';
          return (
            <span
              className="broadcast-platform"
              key={id}
              style={style}
              aria-busy={pending}
              title={t(status && active(status) && !starting ? labels[status] : labels.connecting)}
            >
              {t(platforms[id].label)}
            </span>
          );
        })}
      </button>
      {state && state.limited > 0 && !open ? (
        <output className="settings-sharing-help">{t('Check missed or capped entries.')}</output>
      ) : null}
      {open && host && snapshot && state
        ? createPortal(
            <dialog
              className="broadcast settings-dialog"
              ref={dialog}
              aria-labelledby="broadcast-heading"
              onClose={(event) => {
                if (event.target !== event.currentTarget) return;
                host.closeSetup();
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
                  tabs={displayPlatforms.map((id) => ({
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
                    content: <ProviderSettings id={id} host={host} state={state} locked={locked} />,
                  }))}
                />
                <EntrySettings host={host} state={state} snapshot={snapshot} />
                {state.limited > 0 ? (
                  <div className="broadcast-warning" role="alert">
                    {t(state.failed ? 'Some entries could not be confirmed.' : 'Some entries reached a marble limit.')}
                    <button type="button" onClick={() => host.dismiss()}>
                      {t('Dismiss')}
                    </button>
                  </div>
                ) : null}
                <footer>
                  <small>
                    {t(
                      'Keep the host tab open. Links are remembered for 30 days on this browser. Disconnect to forget.'
                    )}
                  </small>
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

function ProviderSettings({ id, host, state, locked }: ConnectedProps & { id: Platform; locked: boolean }) {
  const overlay = useRef<HTMLInputElement>(null);
  const platform = platforms[id];
  const { status, saving, saved, forgetting, storageError } = state.connections[id];
  const connected = active(status);
  const configured = state.available === null || state.available.includes(id);
  const prefix = id.toUpperCase();

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (connected || !configured || locked || forgetting) return;
        host.connect(id, overlay.current?.value.trim() ?? '');
        if (overlay.current) overlay.current.value = '';
      }}
    >
      <div className="settings-general-group">
        <div className="broadcast-connection">
          <div>
            <strong>{t(platform.label)}</strong>
            <output className={status === 'live' ? 'broadcast-live' : ''}>
              {t(saving ? 'Saving connection…' : configured ? labels[status] : 'App setup required')}
            </output>
          </div>
          <button
            type={connected ? 'button' : 'submit'}
            onClick={
              connected
                ? (event) => {
                    event.preventDefault();
                    void host.disconnect(id);
                  }
                : undefined
            }
            className={connected ? 'broadcast-stop' : 'broadcast-connect'}
            disabled={forgetting || (!connected && (locked || !configured))}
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
        {saved && !connected ? (
          <button
            type="button"
            className="broadcast-forget"
            disabled={forgetting}
            onClick={() => void host.disconnect(id)}
          >
            {t('Forget saved connection')}
          </button>
        ) : null}
        {storageError ? (
          <small role="alert">
            {t(
              storageError === 'forget'
                ? 'Could not remove the saved connection. Try again.'
                : 'Connected for this session only. Could not save the connection.'
            )}
          </small>
        ) : null}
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
            <small>{t('Keep this private URL off your stream.')}</small>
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
    </form>
  );
}

function EntrySettings({ host, state, snapshot }: ConnectedProps & { snapshot: RoomSnapshot }) {
  const { rules } = state;
  const [showRates, setShowRates] = useState(false);
  const live = displayPlatforms.filter((id) => state.connections[id].status === 'live');
  const canChat = live.some((id) => platforms[id].chat);
  const canDonate = live.some((id) => platforms[id].donation);
  const chatEnabled = canChat && rules.chat;
  const donationEnabled = canDonate && rules.donation;
  const commandsValid = !chatEnabled || parseCommands(rules.commands).length > 0;
  const members = snapshot.participants.filter((member) => member.source);
  return (
    <>
      <div className="settings-general-group broadcast-section">
        <SettingsToggle
          id="broadcast-chat"
          icon={MessageCircle}
          label={t('Chat entries')}
          checked={chatEnabled}
          disabled={!canChat}
          onChange={(chat) => host.configure({ chat })}
        />
        <div className="broadcast-field" aria-disabled={!chatEnabled}>
          <SettingsRow htmlFor="broadcast-commands" label={t('Join commands for all channels')}>
            <input
              id="broadcast-commands"
              type="text"
              value={rules.commands}
              disabled={!chatEnabled}
              aria-invalid={!commandsValid}
              aria-describedby="broadcast-commands-help"
              spellCheck={false}
              maxLength={120}
              onChange={(e) => host.configure({ commands: e.currentTarget.value })}
            />
          </SettingsRow>
          <small id="broadcast-commands-help">
            {commandsValid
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
          onChange={(donation) => host.configure({ donation })}
        />
        <div className="broadcast-gifts" aria-disabled={!donationEnabled}>
          <SettingsToggle
            id="broadcast-video"
            label={t('Include video donations')}
            checked={rules.includeVideo === true}
            disabled={!donationEnabled || !live.some((id) => id === 'chzzk' || id === 'toonation' || id === 'soop')}
            onChange={(includeVideo) => host.configure({ includeVideo })}
          />
          <SettingsToggle
            id="broadcast-ad-balloon"
            label={t('Include ad balloons')}
            checked={rules.includeAdBalloon === true}
            disabled={!donationEnabled || !live.includes('soop')}
            onChange={(includeAdBalloon) => host.configure({ includeAdBalloon })}
          />
          <SettingsRow className="broadcast-basis" label={t('Marble allocation')}>
            <SegmentedControl
              label={t('Marble allocation')}
              value={rules.multiply ? 'amount' : 'donation'}
              disabled={!donationEnabled}
              options={[
                { value: 'donation', label: t('Per donation') },
                { value: 'amount', label: t('By amount') },
              ]}
              onChange={(mode) => host.configure({ multiply: mode === 'amount' })}
            />
          </SettingsRow>
          <div className="broadcast-numbers">
            <AmountInput
              id="broadcast-step"
              disabled={!donationEnabled || !rules.multiply}
              label={t('Won per marble')}
              max={1_000_000_000}
              value={rules.step}
              onCommit={(step) => host.configure({ step })}
            >
              <button
                type="button"
                className="broadcast-edit-rates"
                aria-haspopup="dialog"
                disabled={!donationEnabled || !rules.multiply}
                onClick={() => setShowRates(true)}
              >
                {t('Conversion rates')}
              </button>
            </AmountInput>
            {showRates ? (
              <RateDialog
                rates={rules.rates}
                onClose={() => setShowRates(false)}
                onApply={(rates) => host.configure({ rates })}
              />
            ) : null}
            <AmountInput
              id="broadcast-cap"
              disabled={!donationEnabled}
              label={t('Donation marbles per account')}
              max={1000}
              value={rules.cap}
              onCommit={(cap) => host.configure({ cap })}
            />
          </div>
          <small>
            {rules.multiply
              ? t('Only whole marbles count. Remainders are discarded per donation.')
              : t('Each donation adds one marble.')}
          </small>
        </div>
      </div>
      <p className="broadcast-summary">
        {t('Viewers {people} · Marbles {count}', { people: members.length, count: roomMarbles(members) })}
      </p>
    </>
  );
}

// Keep the previous live rule until the host finishes editing. In particular,
// replacing "1000" with "2000" must not briefly grant a marble per unit.
function AmountInput({
  id,
  disabled,
  children,
  label,
  value,
  max,
  onCommit,
}: {
  id: string;
  disabled: boolean;
  children?: ReactNode;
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
          const number = input.valueAsNumber;
          const next = input.validity.valid && Number.isSafeInteger(number) ? number : value;
          input.value = String(next);
          if (value !== next) onCommit(next);
        }}
      />
      {children}
    </SettingsRow>
  );
}

type Rates = Record<DonationUnit, number>;

function RateDialog({
  rates,
  onClose,
  onApply,
}: {
  rates: Rates;
  onClose: () => void;
  onApply: (rates: Rates) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<Record<DonationUnit, string | number>>(rates);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const defaults = () => {
    const next = { ...rates };
    for (const id of donationUnits) next[platforms[id].unit] = platforms[id].wonPerUnit;
    setDraft(next);
  };
  return createPortal(
    <dialog
      className="broadcast-rate-dialog settings-dialog"
      aria-labelledby="broadcast-rate-title"
      ref={dialog}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <header>
        <h2 id="broadcast-rate-title">
          <Coins size={20} aria-hidden="true" />
          {t('Conversion rates')}
        </h2>
        <button type="button" className="broadcast-x" onClick={() => dialog.current?.close()} aria-label={t('Close')}>
          <X size={19} aria-hidden="true" />
        </button>
      </header>
      <form
        className="broadcast-content settings-panel"
        onSubmit={(event) => {
          event.preventDefault();
          const next = { ...rates };
          for (const id of donationUnits) {
            const { unit } = platforms[id];
            const value = Number(draft[unit]);
            if (!validWonRate(value)) return;
            next[unit] = value;
          }
          onApply(next);
          dialog.current?.close();
        }}
      >
        <small>{t('Set the value of each unit in won. Changes apply to new donations.')}</small>
        {donationUnits.map((id) => {
          const { label, unit } = platforms[id];
          const field = `broadcast-rate-${unit.toLowerCase().replace(/ /g, '-')}`;
          return (
            <SettingsRow key={unit} htmlFor={field} label={`${t(label)} · ${t(unit)}`}>
              <input
                id={field}
                type="number"
                inputMode="decimal"
                required
                min={0.01}
                max={1_000_000}
                step={0.01}
                value={draft[unit]}
                onChange={(event) => setDraft({ ...draft, [unit]: event.currentTarget.value })}
              />
            </SettingsRow>
          );
        })}
        <footer>
          <button type="button" className="broadcast-rate-reset" onClick={defaults}>
            {t('Reset to defaults')}
          </button>
          <button type="button" onClick={() => dialog.current?.close()}>
            {t('Cancel')}
          </button>
          <button type="submit">{t('Apply')}</button>
        </footer>
      </form>
    </dialog>,
    document.body
  );
}
