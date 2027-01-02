import { CircleCheck, Heart, UserRoundPlus } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { StreamActivity } from '../broadcast/control';
import type { BroadcastHost } from '../broadcast/host';
import { displayPlatforms, MAX_ENTRY_BATCH, type Platform, platforms } from '../broadcast/platforms';
import { getLocale, translate as t } from '../localization';
import type { SharedRoomClient, SharedRoomClientEvent } from '../sharedRoomClient';
import { broadcastBadge } from './settings/broadcastBadge';

type Activity =
  | StreamActivity
  | { kind: 'join'; source: 'qr'; displayName: string }
  | { kind: 'connected'; source: Platform };
type Card = { id: number; activity: Activity; expires: number; leaving?: boolean };

const lifetime = 5_000;
// Queued bursts retain their original admission window.
const maxQueueAge = 10_000;
const fade = 260;
const spacing = 230;
const burstSpacing = 125;

function ActivityContent({ activity }: { activity: Activity }) {
  const platform = activity.source === 'qr' ? null : platforms[activity.source];
  const Icon = activity.kind === 'donation' ? Heart : activity.kind === 'join' ? UserRoundPlus : CircleCheck;
  return (
    <>
      <Icon size={19} aria-hidden="true" />
      <div className="room-notification-text">
        <div>
          <span className="room-notification-source" style={platform ? broadcastBadge(platform.badgeColor) : undefined}>
            {platform ? t(platform.label) : 'QR'}
          </span>
          {activity.kind !== 'connected' && <bdi>{activity.displayName}</bdi>}
          {activity.kind === 'join' && <span>{t('Joined the roster')}</span>}
          {activity.kind === 'connected' && <span>{t('Connected successfully')}</span>}
        </div>
        {activity.kind === 'donation' && (
          <div className="room-notification-amount">
            <span>
              {t('Donated {amount} {unit}', {
                amount: activity.amount.toLocaleString(getLocale()),
                unit: t(platforms[activity.source].unit),
              })}
            </span>
            <strong>{t('Marbles +{count}', { count: activity.marbles.toLocaleString(getLocale()) })}</strong>
          </div>
        )}
      </div>
    </>
  );
}

export function RoomNotifications({ client, host }: { client: SharedRoomClient; host: BroadcastHost }) {
  const container = useRef<HTMLDivElement>(null);
  const [cards, setCards] = useState<Card[]>([]);

  // A modal dialog otherwise dims or completely covers its connection notice.
  const latest = cards[cards.length - 1]?.id;
  useLayoutEffect(() => {
    const region = container.current;
    if (!region?.showPopover) return;
    if (latest === undefined) {
      region.removeAttribute('popover');
    } else if (!region.popover && document.querySelector('dialog[open]')) {
      region.popover = 'manual';
      region.showPopover();
    }
  }, [latest]);

  useEffect(() => {
    const region = container.current;
    if (!region) return;
    const style = region.style;
    let nextId = 0;
    let nextArrival = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let visible: Card[] = [];
    let capacity = 1;
    const pending: { activity: Activity; received: number }[] = [];

    // The browser moves the cards. Only wake for an arrival, expiry or resize.
    function advance() {
      clearTimeout(timer);
      const now = Date.now();
      while (pending.length && pending[0].received + maxQueueAge <= now) pending.shift();
      visible = visible.filter((card) => !card.leaving || card.expires > now);
      if (pending.length && now >= nextArrival) {
        const item = pending.shift();
        if (item) visible.push({ id: nextId++, activity: item.activity, expires: now + lifetime });
        // Finish each slide before starting another, even for a full server batch.
        const interval = pending.length > 6 ? burstSpacing : spacing;
        style.setProperty('--notice-motion', `${interval}ms`);
        nextArrival = now + interval;
      }
      visible = visible.map((card, index) =>
        !card.leaving && (card.expires <= now || index < visible.length - capacity)
          ? { ...card, leaving: true, expires: now + fade }
          : card
      );
      setCards(visible);
      const next = Math.min(pending.length ? nextArrival : Infinity, ...visible.map((card) => card.expires));
      if (Number.isFinite(next)) timer = setTimeout(advance, Math.max(0, next - now));
    }

    function enqueue(activities: readonly Activity[]) {
      const received = Date.now();
      const waiting = pending.length > 0;
      for (const activity of activities) pending.push({ activity, received });
      // Keep bursts bounded, including while a background tab throttles timers.
      if (pending.length > MAX_ENTRY_BATCH) pending.splice(0, pending.length - MAX_ENTRY_BATCH);
      if (!waiting) advance();
    }

    const resize = new ResizeObserver(() => {
      const step = Number.parseFloat(getComputedStyle(region).getPropertyValue('--notice-step'));
      capacity = Math.max(1, Math.floor(region.clientHeight / step));
      if (visible.length) advance();
    });
    resize.observe(region);
    const onRoom = (event: Event) => {
      const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
      if (detail.type === 'qr.join') enqueue([{ kind: 'join', source: 'qr', displayName: detail.displayName }]);
      if (detail.type === 'broadcast.activity') enqueue(detail.items);
    };
    client.addEventListener('room', onRoom);
    let previous = host.snapshot().connections;
    const unsubscribe = host.subscribe(() => {
      const current = host.snapshot().connections;
      for (const source of displayPlatforms) {
        if (current[source].status === 'live' && previous[source].status !== 'live') {
          enqueue([{ kind: 'connected', source }]);
        }
      }
      previous = current;
    });
    return () => {
      clearTimeout(timer);
      resize.disconnect();
      client.removeEventListener('room', onRoom);
      unsubscribe();
    };
  }, [client, host]);

  return (
    <div
      ref={container}
      className="room-notifications"
      role="log"
      aria-live="polite"
      aria-relevant="additions"
      aria-label={t('Notifications')}
    >
      {cards.map(({ id, activity, leaving }, index) => (
        <div
          className={`room-notification${leaving ? ' leaving' : ''}`}
          key={id}
          data-kind={activity.kind}
          style={{ transform: `translateY(calc(${index + 1 - cards.length} * var(--notice-step)))` }}
        >
          <ActivityContent activity={activity} />
        </div>
      ))}
    </div>
  );
}
