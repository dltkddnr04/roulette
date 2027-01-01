import { MAX_CATCH_UP_PHYSICS_STEPS } from '../raceSimulation';
import type { RoundSession, RoundStepCallbacks } from '../roundSession';

function yieldForInput(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      if (signal.aborted) reject(new Error('Shared replay was cancelled'));
      else resolve();
    }, 0);
  });
}

/** Advance a reconstructed round without presenting intermediate frames. */
export async function advanceSharedReplay(
  session: RoundSession,
  physicsTick: number,
  callbacks: RoundStepCallbacks,
  signal: AbortSignal,
  isFinished: () => boolean,
  elapsedSinceSample: () => number,
  playbackSpeed: () => number,
  fastForwardSpeed: () => number
): Promise<void> {
  while (!isFinished() && session.getPhysicsTick() < physicsTick) {
    const count = Math.min(MAX_CATCH_UP_PHYSICS_STEPS, physicsTick - session.getPhysicsTick());
    if (session.advanceExactSteps(count, callbacks) !== count) {
      throw new Error('Shared replay stopped before the sampled physics tick');
    }
    if (!isFinished() && session.getPhysicsTick() < physicsTick) await yieldForInput(signal);
  }

  let appliedElapsed = 0;
  while (!isFinished()) {
    const observedElapsed = elapsedSinceSample();
    if (!Number.isFinite(observedElapsed)) throw new Error('Shared replay sample time is invalid');
    const elapsedDelta = Math.max(0, observedElapsed - appliedElapsed);
    const completed = session.advanceCatchUp(
      elapsedDelta,
      playbackSpeed(),
      fastForwardSpeed(),
      callbacks,
      MAX_CATCH_UP_PHYSICS_STEPS
    );
    appliedElapsed = Math.max(appliedElapsed, observedElapsed);
    if (!session.hasPendingPhysicsSteps()) break;
    if (completed === 0) throw new Error('Shared replay could not consume elapsed physics time');
    if (!isFinished()) await yieldForInput(signal);
  }
}
