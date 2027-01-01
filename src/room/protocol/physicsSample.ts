import type { RoomHostSyncResponseMessage } from '../../sharedRoomProtocol';
import { isFiniteNumber, isIntegerInRange, type RecordLike } from './guards';
import { validateSharedPlaybackState } from './playback';

type PhysicsSample = Pick<RoomHostSyncResponseMessage, 'physicsTick' | 'sampledAt' | 'playback' | 'playbackSequence'>;

/** Host responses and guest catch-up messages carry the same sampled state. */
export function parsePhysicsSample(value: RecordLike): PhysicsSample | null {
  const { physicsTick, sampledAt, playbackSequence } = value;
  if (!isIntegerInRange(physicsTick, 0) || !isFiniteNumber(sampledAt) || !isIntegerInRange(playbackSequence, 0)) {
    return null;
  }
  const playback = validateSharedPlaybackState(value.playback);
  return playback ? { physicsTick, sampledAt, playback, playbackSequence } : null;
}
