import type { SharedPlaybackPatch, SharedPlaybackState } from '../../sharedRoomProtocol';
import { SHARED_ROOM_MAX_PLAYBACK_SPEED } from './constants';
import { isFiniteNumber, isRecord } from './guards';

export const DEFAULT_SHARED_PLAYBACK: SharedPlaybackState = Object.freeze({
  speed: 1,
  fastForward: false,
});

export function validateSharedPlaybackState(value: unknown): SharedPlaybackState | null {
  if (!isRecord(value)) return null;
  if (
    !isFiniteNumber(value.speed) ||
    value.speed <= 0 ||
    value.speed > SHARED_ROOM_MAX_PLAYBACK_SPEED ||
    typeof value.fastForward !== 'boolean'
  ) {
    return null;
  }
  return { speed: value.speed, fastForward: value.fastForward };
}

export function validateSharedPlaybackPatch(value: unknown): SharedPlaybackPatch | null {
  if (!isRecord(value)) return null;
  if (value.speed === undefined && value.fastForward === undefined) return null;
  if (
    (value.speed !== undefined &&
      (!isFiniteNumber(value.speed) || value.speed <= 0 || value.speed > SHARED_ROOM_MAX_PLAYBACK_SPEED)) ||
    (value.fastForward !== undefined && typeof value.fastForward !== 'boolean')
  ) {
    return null;
  }
  return {
    ...(value.speed !== undefined ? { speed: value.speed } : {}),
    ...(value.fastForward !== undefined ? { fastForward: value.fastForward } : {}),
  };
}

export function copyPlayback(playback: SharedPlaybackState): SharedPlaybackState {
  return { speed: playback.speed, fastForward: playback.fastForward };
}
