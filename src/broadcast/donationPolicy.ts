// Pure packet policy shared by server adapters and browser-side receivers.
// Evaluate before caching receipts, normalizing accounts or queuing entries.
type Fields = Readonly<Record<string, unknown>>;
const markers = ['test', 'isTest', 'is_test', 'test_noti', 'replay_noti', 'replay', 'isReplay', 'is_replay'] as const;

function marked(fields: Fields): boolean {
  return markers.some((key) => {
    const value = fields[key];
    if (value == null || value === false || value === 0) return false;
    // Unknown values on a test/replay marker are not proof of a live gift.
    return typeof value !== 'string' || !/^(?:0|false|n|no)?$/i.test(value.trim());
  });
}

export function acceptChzzkDonation(data: Fields, includeVideo = false): boolean {
  if (marked(data)) return false;
  // Older packets did not include donationType.
  return (
    data.donationType === undefined ||
    data.donationType === 'CHAT' ||
    (data.donationType === 'VIDEO' && includeVideo === true)
  );
}

export function acceptToonationDonation(envelope: Fields, content: Fields, includeVideo = false): boolean {
  if (marked(envelope) || marked(content)) return false;
  return content.video_info == null || includeVideo === true;
}
