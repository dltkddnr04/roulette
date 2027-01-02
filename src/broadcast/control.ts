import { type DirectNotice, type DirectPacket, parseDirectNotice, parsePacket } from './directProtocol';
import { isPlatform, type Platform, platforms } from './platforms';
import { type EntryRules, validWonRate } from './rules';

export type BroadcastError = 'auth' | 'network' | 'permission' | 'unavailable' | 'ended' | 'overlay';

// Hosts report normalized events. Only the room computes and applies payouts.
// chat and donation are the subscriptions authorized at login. The host may
// pause either entry source without changing those grants or opening a socket.
export type StreamSettings = EntryRules & {
  commands: string;
  /** Opt in to private, transient activity notices for this host only. */
  notifications?: boolean;
  participation?: Pick<EntryRules, 'chat' | 'donation'>;
};
type Link = { source: Platform; id: string };
export type StreamControl = Link & {
  type: 'host.broadcast';
} & (
    | { action: 'start'; settings: StreamSettings; ticket?: string; overlay?: string }
    | { action: 'configure' | 'resume'; settings: StreamSettings }
    | { action: 'stop' }
    | { action: 'direct'; epoch: string; packet: DirectPacket }
  );
export type StreamStatus = BroadcastError | 'connecting' | 'live' | 'retrying' | 'unconfigured' | 'limited';
export type StreamActivity =
  | { kind: 'join'; source: Platform; displayName: string }
  | { kind: 'donation'; source: Platform; displayName: string; amount: number; marbles: number };
export type StreamNotice =
  | DirectNotice
  | { type: 'broadcast.activity'; items: readonly StreamActivity[] }
  | (Link & { type: 'broadcast.status'; status: StreamStatus })
  | { type: 'broadcast.warning'; limited: number; failed: boolean };

type Fields = Record<string, unknown>;
export const validLinkId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

const statuses: readonly StreamStatus[] = [
  'auth',
  'permission',
  'unavailable',
  'network',
  'ended',
  'overlay',
  'connecting',
  'live',
  'retrying',
  'unconfigured',
  'limited',
];

function parseEntryRules(source: Platform, input: Fields): EntryRules | null {
  const { chat, donation, includeVideo, multiply, step, wonPerUnit, cap } = input;
  if (
    typeof chat !== 'boolean' ||
    (chat && !platforms[source].chat) ||
    typeof donation !== 'boolean' ||
    (donation && !platforms[source].donation) ||
    !(chat || donation) ||
    (includeVideo !== undefined && typeof includeVideo !== 'boolean') ||
    typeof multiply !== 'boolean' ||
    typeof step !== 'number' ||
    !Number.isSafeInteger(step) ||
    step < 1 ||
    step > 1_000_000_000 ||
    (wonPerUnit !== undefined && !validWonRate(wonPerUnit)) ||
    typeof cap !== 'number' ||
    !Number.isSafeInteger(cap) ||
    cap < 1 ||
    cap > 1000
  )
    return null;
  return {
    chat,
    donation,
    ...(includeVideo !== undefined && { includeVideo }),
    multiply,
    step,
    cap,
    ...(wonPerUnit !== undefined && { wonPerUnit }),
  };
}

function parseParticipation(
  participation: unknown,
  rules: EntryRules
): Pick<EntryRules, 'chat' | 'donation'> | null | undefined {
  if (participation === undefined) return undefined;
  if (!participation || typeof participation !== 'object' || Array.isArray(participation)) return null;
  const { chat: useChat, donation: useDonation } = participation as Fields;
  if (
    typeof useChat !== 'boolean' ||
    typeof useDonation !== 'boolean' ||
    (useChat && !rules.chat) ||
    (useDonation && !rules.donation)
  )
    return null;
  return { chat: useChat, donation: useDonation };
}

export function parseSettings(source: Platform, input: unknown): StreamSettings | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const fields = input as Fields;
  const rules = parseEntryRules(source, fields);
  const { commands, notifications } = fields;
  if (
    !rules ||
    typeof commands !== 'string' ||
    commands.length > 120 ||
    /\p{Cc}/u.test(commands) ||
    (notifications !== undefined && typeof notifications !== 'boolean')
  )
    return null;
  const participation = parseParticipation(fields.participation, rules);
  if (participation === null) return null;
  return {
    ...rules,
    commands,
    ...(notifications !== undefined && { notifications }),
    ...(participation !== undefined && { participation }),
  };
}

export function parseControl(value: Fields): StreamControl | null {
  const { source, id, action } = value;
  if (!isPlatform(source) || !validLinkId(id)) return null;
  const base = { type: 'host.broadcast' as const, source, id };
  if (action === 'direct' && validLinkId(value.epoch)) {
    const packet = parsePacket(value.packet);
    return packet && { ...base, action, epoch: value.epoch, packet };
  }
  if (action === 'stop') return { ...base, action };
  const settings = parseSettings(source, value.settings);
  if (!settings) return null;
  if (action === 'configure' || action === 'resume') return { ...base, action, settings };
  if (action !== 'start') return null;
  if (platforms[source].auth === 'overlay') {
    const overlay = value.overlay;
    return typeof overlay === 'string' && overlay.length > 0 && overlay.length <= 1024
      ? { ...base, action, settings, overlay }
      : null;
  }
  const ticket = value.ticket;
  return typeof ticket === 'string' && /^[\w-]{43}$/.test(ticket) ? { ...base, action, settings, ticket } : null;
}

export function parseNotice(value: Fields): StreamNotice | null {
  const { source, id, status, limited, failed } = value;
  if (value.type === 'broadcast.warning') {
    return typeof limited === 'number' && Number.isSafeInteger(limited) && limited >= 0 && typeof failed === 'boolean'
      ? { type: 'broadcast.warning', limited, failed }
      : null;
  }
  if (!isPlatform(source) || !validLinkId(id)) return null;
  if (value.type === 'broadcast.direct') return parseDirectNotice(value, source, id);
  const known = statuses.find((item) => item === status);
  return known ? { type: 'broadcast.status', source, id, status: known } : null;
}
