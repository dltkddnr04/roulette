import type {
  RoomGuestSyncRequestMessage,
  RoomHostSyncResponseMessage,
  ScheduledRound,
  SharedRoomSyncFailureReason,
} from '../../sharedRoomProtocol';
import { SHARED_ROOM_MAX_PARTICIPANTS } from '../../sharedRoomProtocol';
import type { PersistedRoomState, PersistedSyncRequest } from './stateCodec';

const SYNC_REQUEST_TIMEOUT_MS = 10000;
const SYNC_SAMPLE_MAX_AGE_MS = 5000;
const SYNC_SAMPLE_MAX_FUTURE_MS = 2000;

type RequestDecision = 'accepted' | 'duplicate' | 'timeout' | 'host_unavailable';

/** Host replies carry no guest identity. Reserve a unique request ID as well
 * as a single outstanding sample per participant and round. */
export function enqueueSync(
  requests: PersistedSyncRequest[],
  participantId: string,
  message: RoomGuestSyncRequestMessage,
  now: number
): RequestDecision {
  const { requestId, roundId } = message;
  for (const request of requests) {
    if (request.participantId === participantId && request.roundId === roundId) {
      return request.requestId === requestId ? 'duplicate' : 'timeout';
    }
    if (request.requestId === requestId) return 'timeout';
  }
  if (requests.length >= SHARED_ROOM_MAX_PARTICIPANTS) return 'host_unavailable';
  requests.push({ requestId, participantId, roundId, createdAt: now, expiresAt: now + SYNC_REQUEST_TIMEOUT_MS });
  return 'accepted';
}

// Remove the selected requests without disturbing the ordering of survivors.
export function takeSyncRequests(
  state: PersistedRoomState,
  matches: (pending: PersistedSyncRequest) => boolean
): PersistedSyncRequest[] {
  const pending = state.pendingSyncRequests;
  const taken: PersistedSyncRequest[] = [];
  let kept = 0;
  for (const request of pending) {
    if (matches(request)) taken.push(request);
    else pending[kept++] = request;
  }
  pending.length = kept;
  return taken;
}

type SampleDecision =
  | { type: 'failed'; reason: SharedRoomSyncFailureReason }
  | { type: 'departed' }
  | { type: 'deliver'; round: ScheduledRound };

// A disconnected participant can still resume before the original deadline.
// A departed one cannot. Let the transport distinguish those cases.
export function checkSyncSample(
  state: PersistedRoomState,
  pending: PersistedSyncRequest,
  message: RoomHostSyncResponseMessage,
  now: number
): SampleDecision {
  if (now >= pending.expiresAt) return { type: 'failed', reason: 'timeout' };
  if (state.status !== 'open') return { type: 'failed', reason: 'room_closed' };
  const round = state.scheduledRound;
  if (!round || round.roundId !== pending.roundId || round.roundId !== message.roundId || round.status !== 'running') {
    return { type: 'failed', reason: 'round_not_running' };
  }
  if (
    message.sampledAt < pending.createdAt - SYNC_SAMPLE_MAX_FUTURE_MS ||
    message.sampledAt > now + SYNC_SAMPLE_MAX_FUTURE_MS ||
    now - message.sampledAt > SYNC_SAMPLE_MAX_AGE_MS
  ) {
    return { type: 'failed', reason: 'invalid_sample' };
  }
  if (!state.participants.some((participant) => participant.participantId === pending.participantId))
    return { type: 'departed' };
  return { type: 'deliver', round };
}
