import type { StoredMember } from '../../broadcast/server/enrollment';
import { equalSecrets, generateToken, hashSecret } from '../../server/credentials';
import {
  entriesPaused,
  hasRoomSource,
  isValidRoomDisplayName,
  normalizeRoomDisplayName,
  type RoomHelloMessage,
  roomMarbles,
  SHARED_ROOM_MAX_PARTICIPANTS,
} from '../../sharedRoomProtocol';
import { refreshRoomExpiry } from './alarms';
import type { PersistedRoomState, PersistedSyncRequest } from './stateCodec';
import { takeSyncRequests } from './sync';

type Credentials =
  | { type: 'host'; hash: string | null }
  | { type: 'missing-name' }
  | { type: 'resume'; participantId: string; resumeToken: string; hash: string }
  | { type: 'join'; participantId: string; resumeToken: string; hash: string; displayName: string };

type Rejected = { type: 'error'; code: string; message: string };
type Host = { type: 'host'; save: boolean; released: boolean; failed: PersistedSyncRequest[] };
type Guest = { type: 'guest'; save: boolean; participant: StoredMember; resumeToken: string; resumed: boolean };
export type Admission = Host | Guest | Rejected;

/** Hash before reading the room. A concurrent leave or host reset can occur
 * while Web Crypto is pending. An old identity must never silently rejoin. */
export async function resolveCredentials(message: RoomHelloMessage): Promise<Credentials> {
  if (message.role === 'host')
    return { type: 'host', hash: message.hostToken ? await hashSecret(message.hostToken) : null };
  const { participantId, resumeToken } = message;
  if (participantId && resumeToken)
    return { type: 'resume', participantId, resumeToken, hash: await hashSecret(resumeToken) };
  if (!message.displayName) return { type: 'missing-name' };
  const id = generateToken(18);
  const token = generateToken(32);
  return {
    type: 'join',
    participantId: id,
    resumeToken: token,
    hash: await hashSecret(token),
    displayName: message.displayName,
  };
}

const error = (code: string, message: string): Rejected => ({ type: 'error', code, message });

function admitHost(state: PersistedRoomState, now: number): Host {
  // A host cannot continue the displaced connection's preparation or
  // produce samples requested from its predecessor's local simulation.
  const failed = state.pendingSyncRequests;
  state.pendingSyncRequests = [];
  const released = !!state.preparation;
  const reconnected = state.hostDisconnectCheckAt !== undefined;
  state.preparation = undefined;
  state.hostDisconnectCheckAt = undefined;
  const extended = refreshRoomExpiry(state, now);
  if (released || extended || reconnected) {
    // Reconnection and lifetime extension have distinct revision steps in v6.
    if (released || extended) state.revision++;
    if (reconnected) state.revision++;
    state.updatedAt = now;
  }
  return { type: 'host', save: released || extended || reconnected || failed.length > 0, released, failed };
}

function resumeGuest(
  state: PersistedRoomState,
  identity: Extract<Credentials, { type: 'resume' }>,
  now: number
): Guest | Rejected {
  const participant = state.participants.find((candidate) => candidate.participantId === identity.participantId);
  if (!participant || participant.source || !equalSecrets(identity.hash, participant.resumeTokenHash))
    return error('roster_cleared', 'Your entry is no longer in the room. Join again to participate.');
  // On "joined" the guest discards its pending request and issues a new ID.
  // Retire only this participant's prior request, even if no reply arrived.
  const obsolete = takeSyncRequests(state, (request) => request.participantId === identity.participantId);
  const extended = refreshRoomExpiry(state, now);
  if (extended) {
    state.revision++;
    state.updatedAt = now;
  }
  return {
    type: 'guest',
    save: extended || obsolete.length > 0,
    participant,
    resumeToken: identity.resumeToken,
    resumed: true,
  };
}

function joinGuest(
  state: PersistedRoomState,
  identity: Extract<Credentials, { type: 'join' | 'missing-name' }>,
  now: number
): Guest | Rejected {
  const paused = entriesPaused(state);
  if (paused || !state.joinsOpen)
    return error('joins_paused', paused ? 'Entries are paused until the round ends.' : 'QR entries are closed.');
  if (identity.type === 'missing-name' || !isValidRoomDisplayName(identity.displayName))
    return error('invalid_name', 'Display name is invalid');
  if (roomMarbles(state.participants) >= SHARED_ROOM_MAX_PARTICIPANTS)
    return error('room_full', 'Room participant limit reached');
  const displayName = normalizeRoomDisplayName(identity.displayName);
  const key = displayName.toLowerCase();
  if (state.participants.some((p) => p.displayName.toLowerCase() === key))
    return error('name_duplicate', 'Display name is already in use');
  const participant: StoredMember = {
    participantId: identity.participantId,
    displayName,
    joinedAt: now,
    order: state.nextParticipantOrder,
    resumeTokenHash: identity.hash,
  };
  state.nextParticipantOrder++;
  state.participants.push(participant);
  state.revision++;
  state.updatedAt = now;
  refreshRoomExpiry(state, now);
  return { type: 'guest', save: true, participant, resumeToken: identity.resumeToken, resumed: false };
}

/** Mutate a private snapshot synchronously. The transport owns the commit,
 * socket replacement and notifications, in that order. */
export function admitConnection(state: PersistedRoomState, identity: Credentials, now: number): Admission {
  if (identity.type === 'host') {
    if (!identity.hash) return error('invalid_host_token', 'Host credentials are required');
    if (!equalSecrets(identity.hash, state.hostTokenHash))
      return error('invalid_host_token', 'Host credentials are invalid');
  }
  if (state.status === 'expired') return error('room_expired', 'Room has expired');
  if (state.status === 'closed')
    return error('room_closed', identity.type === 'host' ? 'Room is closed' : 'Room is not accepting guests');
  if (identity.type === 'host') return admitHost(state, now);
  if (!hasRoomSource(state.mode, 'sharing')) return error('sharing_disabled', 'Sharing is turned off.');
  return identity.type === 'resume' ? resumeGuest(state, identity, now) : joinGuest(state, identity, now);
}
