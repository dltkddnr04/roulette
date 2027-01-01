/**
 * Public wire contract shared by the browser room client and the Worker.
 * Decoders live in room/protocol and have no simulation dependencies.
 */
import type { StreamControl, StreamNotice } from './broadcast/control';
import type {
  SHARED_ROOM_PROTOCOL_VERSION,
  SHARED_ROOM_REPLAY_VERSION,
  SHARED_ROOM_SYNC_FAILURE_REASONS,
} from './room/protocol/constants';
import { type RosterSource, roomMarbles } from './room/protocol/values';
import type { RoomAvatar } from './roomAvatar';
import type { SimulationRuleset } from './simulationRules';

export { parseRoomClientMessage } from './room/protocol/clientMessages';
export {
  ROOM_VERSION_ERROR,
  SHARED_ROOM_CONTROL_LEAD_MS,
  SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH,
  SHARED_ROOM_MAX_MESSAGE_BYTES,
  SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH,
  SHARED_ROOM_MAX_PARTICIPANTS,
  SHARED_ROOM_MAX_PLAYBACK_SPEED,
  SHARED_ROOM_MAX_REQUEST_ID_LENGTH,
  SHARED_ROOM_MAX_ROUND_ID_LENGTH,
  SHARED_ROOM_MAX_TOKEN_LENGTH,
  SHARED_ROOM_PROTOCOL_VERSION,
  SHARED_ROOM_REPLAY_VERSION,
  SHARED_ROOM_START_LEAD_MS,
  SHARED_ROOM_SYNC_FAILURE_REASONS,
  SHARED_ROOM_TTL_MS,
} from './room/protocol/constants';
export { parseRoomServerMessage } from './room/protocol/serverMessages';
export {
  hasRoomSource,
  isRoomMode,
  isValidRoomCode,
  isValidRoomDisplayName,
  normalizeRoomDisplayName,
  roomMarbles,
  roomRoster,
  validateRoomReplay,
  validateSharedPlaybackPatch,
  validateSharedPlaybackState,
} from './room/protocol/values';

export type SharedRoomSyncFailureReason = (typeof SHARED_ROOM_SYNC_FAILURE_REASONS)[number];

export type SharedRoomProtocolVersion = typeof SHARED_ROOM_PROTOCOL_VERSION;
export type SharedRoomReplayVersion = typeof SHARED_ROOM_REPLAY_VERSION;

export type SharedPlaybackState = Readonly<{
  speed: number;
  fastForward: boolean;
}>;

export type SharedPlaybackPatch = Readonly<Partial<SharedPlaybackState>>;

export type ReplayDescriptor = Readonly<{
  version: SharedRoomReplayVersion;
  rulesetVersion?: SimulationRuleset;
  seed: number | string;
  mapIndex: number;
  participants: readonly string[];
  winnerRange: Readonly<{
    start: number;
    end: number;
  }>;
  skillsEnabled: boolean;
}>;

export type RoomStatus = 'open' | 'closed' | 'expired';
export type RoomRoundStatus = 'scheduled' | 'running' | 'finished' | 'cancelled';

export type RoomParticipant = Readonly<{
  participantId: string;
  displayName: string;
  joinedAt: number;
  order: number;
  source?: RosterSource;
  marbles?: number;
}>;

export type RoundEntryPolicy = 'next' | 'pause';
export type RoomSource = 'sharing' | 'broadcast';
// A host may put the room on standby while keeping its server-side logins.
// Standby never accepts a participant, a race, or a new authorization.
export type RoomMode = RoomSource | 'both' | 'standby';
// A zero count removes exactly this viewer. expected guards against racing a
// donation or another host adjustment while the editor is open.
export type RoomViewerEdit = Readonly<{
  type: 'edit-broadcast';
  participantId: string;
  expected: number;
  marbles: number;
}>;
export type RoomRosterAction =
  | 'open-qr'
  | 'close-qr'
  | 'clear-broadcast'
  | 'clear-all'
  | RoomViewerEdit
  | RoundEntryPolicy
  | RoomMode;

export function entriesPaused(room: {
  roundEntryPolicy: RoundEntryPolicy;
  preparation?: { id: string };
  scheduledRound?: { status: RoomRoundStatus };
}): boolean {
  const status = room.scheduledRound?.status;
  return room.roundEntryPolicy === 'pause' && (!!room.preparation || status === 'scheduled' || status === 'running');
}

/** Entry batches append people or increase their counts. Structural changes
 * (clear, leave, preparation or playback) still carry a full snapshot. */
export type RoomRosterUpdate = Readonly<{
  type: 'roster.update';
  roomCode: string;
  revision: number;
  updatedAt: number;
  expiresAt: number;
  people: number;
  marbles: number;
  members: readonly RoomParticipant[];
}>;

export type ScheduledRound = Readonly<{
  roundId: string;
  sequence: number;
  replay: ReplayDescriptor;
  startAt: number;
  status: RoomRoundStatus;
  playback: SharedPlaybackState;
  playbackEffectiveAt: number;
  playbackSequence: number;
}>;

export type RoomRoundResult = Readonly<{
  roundId: string;
  winners: readonly string[];
  reportedAt: number;
}>;

export type RoomSnapshot = Readonly<{
  protocolVersion: SharedRoomProtocolVersion;
  roomCode: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  status: RoomStatus;
  mode: RoomMode;
  joinsOpen: boolean;
  roundEntryPolicy: RoundEntryPolicy;
  preparation?: { readonly id: string };
  participants: readonly RoomParticipant[];
  scheduledRound?: ScheduledRound;
  lastResult?: RoomRoundResult;
}>;

export type RoomHelloMessage = Readonly<{
  type: 'hello';
  protocolVersion: SharedRoomProtocolVersion;
  role: 'host' | 'guest';
  hostToken?: string;
  broadcastSession?: string;
  resumeToken?: string;
  participantId?: string;
  displayName?: string;
  avatar?: string;
  supportsPhysicsTickCatchUp?: true;
}>;

export type RoomPingMessage = Readonly<{
  type: 'ping';
  id: string;
  clientSentAt: number;
}>;

export type RoomHostScheduleMessage = Readonly<{
  type: 'host.schedule';
  requestId: string;
  preparationId?: string;
  replay: ReplayDescriptor;
  playback: SharedPlaybackState;
}>;

export type RoomHostPlaybackControlMessage = Readonly<{
  type: 'host.playback-control';
  roundId: string;
  playback: SharedPlaybackPatch;
}>;

export type RoomHostResultMessage = Readonly<{
  type: 'host.result';
  requestId?: string;
  roundId: string;
  winners: readonly string[];
}>;

export type RoomHostCancelMessage = Readonly<{
  type: 'host.cancel';
  roundId: string;
}>;

export type RoomHostCloseMessage = Readonly<{
  type: 'host.close';
}>;

export type RoomGuestSyncRequestMessage = Readonly<{
  type: 'guest.sync-request';
  requestId: string;
  roundId: string;
}>;

export type RoomHostSyncResponseMessage = Readonly<{
  type: 'host.sync-response';
  requestId: string;
  roundId: string;
  physicsTick: number;
  sampledAt: number;
  playback: SharedPlaybackState;
  playbackSequence: number;
}>;

export type RoomLeaveMessage = Readonly<{
  type: 'leave';
}>;

export type RoomClientMessage =
  | Readonly<{ type: 'avatar.sync' }>
  | Readonly<{ type: 'host.prepare'; requestId: string }>
  | Readonly<{ type: 'host.release'; requestId: string }>
  | StreamControl
  | Readonly<{ type: 'host.roster'; action: RoomRosterAction; expectedRevision?: number }>
  | RoomHelloMessage
  | RoomPingMessage
  | RoomHostScheduleMessage
  | RoomHostPlaybackControlMessage
  | RoomHostResultMessage
  | RoomHostCancelMessage
  | RoomHostCloseMessage
  | RoomGuestSyncRequestMessage
  | RoomHostSyncResponseMessage
  | RoomLeaveMessage;

export type RoomSnapshotMessage = Readonly<{
  type: 'snapshot';
  snapshot: RoomSnapshot;
}>;

export type RoomJoinedMessage = Readonly<{
  type: 'joined';
  participantId: string;
  resumeToken: string;
  snapshot: RoomSnapshot;
}>;

export type RoomRoundScheduledMessage = Readonly<{
  type: 'round.scheduled';
  requestId: string;
  round: ScheduledRound;
}>;

export type RoomRoundStartedMessage = Readonly<{
  type: 'round.started';
  round: ScheduledRound;
}>;

export type RoomRoundSyncRequestMessage = Readonly<{
  type: 'round.sync-request';
  requestId: string;
  roundId: string;
  participantId: string;
}>;

export type RoomRoundCatchupMessage = Readonly<{
  type: 'round.catchup';
  requestId: string;
  round: ScheduledRound;
  physicsTick: number;
  sampledAt: number;
  playback: SharedPlaybackState;
  playbackSequence: number;
}>;

export type RoomRoundCatchupFailedMessage = Readonly<{
  type: 'round.catchup-failed';
  requestId: string;
  roundId: string;
  reason: SharedRoomSyncFailureReason;
}>;

export type RoomRoundPlaybackControlMessage = Readonly<{
  type: 'round.playback-control';
  roundId: string;
  controlSequence: number;
  effectiveAt: number;
  playback: SharedPlaybackState;
}>;

export type RoomRoundResultMessage = Readonly<{
  type: 'round.result';
  result: RoomRoundResult;
  snapshot: RoomSnapshot;
}>;

export type RoomRoundCancelledMessage = Readonly<{
  type: 'round.cancelled';
  roundId: string;
  reason: string;
  snapshot: RoomSnapshot;
}>;

export type RoomClosedMessage = Readonly<{
  type: 'room.closed';
  reason: string;
  snapshot: RoomSnapshot;
}>;

export type RoomPongMessage = Readonly<{
  type: 'pong';
  id: string;
  clientSentAt: number;
  serverTime: number;
  streamIds?: readonly string[];
}>;

export type RoomErrorMessage = Readonly<{
  type: 'error';
  code: string;
  message: string;
  requestId?: string;
}>;

export type RoomConnectionMessage = Readonly<{
  type: 'connection';
  status: 'open' | 'closed';
}>;

export type RoomServerMessage =
  | Readonly<{ type: 'room.avatars'; images: readonly RoomAvatar[]; more?: true }>
  | RoomRosterUpdate
  | StreamNotice
  | RoomSnapshotMessage
  | RoomJoinedMessage
  | RoomRoundScheduledMessage
  | RoomRoundStartedMessage
  | RoomRoundSyncRequestMessage
  | RoomRoundCatchupMessage
  | RoomRoundCatchupFailedMessage
  | RoomRoundPlaybackControlMessage
  | RoomRoundResultMessage
  | RoomRoundCancelledMessage
  | RoomClosedMessage
  | RoomPongMessage
  | RoomErrorMessage
  | RoomConnectionMessage;

export function applyRosterUpdate(snapshot: RoomSnapshot, update: RoomRosterUpdate): RoomSnapshot | null {
  const { revision, updatedAt, expiresAt, people, marbles } = update;
  if (update.roomCode !== snapshot.roomCode || revision <= snapshot.revision) return snapshot;
  const participants = snapshot.participants.slice();
  // Updates are ordered. Keep a monotone cursor rather than scanning
  // the entire roster again for each donation in a broadcast batch.
  let cursor = 0;
  let previousOrder = -1;
  for (const member of update.members) {
    if (member.source === 'legacy' || member.order <= previousOrder) return null;
    previousOrder = member.order;
    if (!participants.length || member.order > participants[participants.length - 1].order) {
      participants.push(member);
      continue;
    }
    while (cursor < participants.length && participants[cursor].order < member.order) cursor++;
    const old = participants[cursor];
    if (
      !old?.source ||
      old.order !== member.order ||
      member.source !== old.source ||
      old.participantId !== member.participantId ||
      old.displayName !== member.displayName ||
      (member.marbles ?? 0) <= (old.marbles ?? 0)
    )
      return null;
    participants[cursor++] = member;
  }
  if (participants.length !== people || roomMarbles(participants) !== marbles) return null;
  return { ...snapshot, revision, updatedAt, expiresAt, participants };
}
