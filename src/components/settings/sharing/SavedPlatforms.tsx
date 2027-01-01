import { useEffect, useState, useSyncExternalStore } from 'react';
import type { BroadcastHost } from '../../../broadcast/host';
import { displayPlatforms, type Platform, platforms } from '../../../broadcast/platforms';
import { forgetPlatform, onPlatformDisconnect, platformStatus } from '../../../broadcast/remembered';
import { translate } from '../../../localization';

// Keep only the provider names from the preflight while the room starts.
// The host still checks the server before attempting to restore any link.
export function useSavedPlatforms(enabled: boolean) {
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
    void platformStatus(controller.signal, (source) => !removed.has(source)).then(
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

export function SavedPlatforms({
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

export function PausedBroadcast({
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
