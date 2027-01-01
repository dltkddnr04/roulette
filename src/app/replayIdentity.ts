import type { ReplayDescriptor } from '../sharedRoomProtocol';

export function sameReplayIdentity(left: ReplayDescriptor, right: ReplayDescriptor): boolean {
  return (
    left.version === right.version &&
    (left.rulesetVersion ?? 1) === (right.rulesetVersion ?? 1) &&
    left.seed === right.seed &&
    left.mapIndex === right.mapIndex &&
    left.skillsEnabled === right.skillsEnabled &&
    left.winnerRange.start === right.winnerRange.start &&
    left.winnerRange.end === right.winnerRange.end &&
    left.participants.length === right.participants.length &&
    left.participants.every((participant, index) => participant === right.participants[index])
  );
}
