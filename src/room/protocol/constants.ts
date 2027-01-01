// V6 makes QR access and streaming independent server-enforced options.
export const SHARED_ROOM_PROTOCOL_VERSION = 6 as const;
export const ROOM_VERSION_ERROR = 'The room version changed. Refresh the page to reconnect.';
export const SHARED_ROOM_REPLAY_VERSION = 1 as const;
export const SHARED_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
export const SHARED_ROOM_START_LEAD_MS = 1500;
export const SHARED_ROOM_CONTROL_LEAD_MS = 150;
export const SHARED_ROOM_MAX_PLAYBACK_SPEED = 8;

export const SHARED_ROOM_MAX_PARTICIPANTS = 1000;
export const SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH = 256;
export const SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH = 128;
export const SHARED_ROOM_MAX_TOKEN_LENGTH = 256;
export const SHARED_ROOM_MAX_REQUEST_ID_LENGTH = 128;
export const SHARED_ROOM_MAX_ROUND_ID_LENGTH = 160;
export const SHARED_ROOM_MAX_MESSAGE_BYTES = 512 * 1024;
export const SHARED_ROOM_SYNC_FAILURE_REASONS = [
  'host_unavailable',
  'round_not_running',
  'timeout',
  'room_closed',
  'invalid_sample',
] as const;

export const ROOM_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{10}$/;
