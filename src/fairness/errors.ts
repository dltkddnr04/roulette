import { HeadlessSimulationCancelledError } from '../headlessSimulation';

export const DEFAULT_RECENT_ERROR = 'Fairness is unavailable';

export class FairnessCancelledError extends Error {
  constructor() {
    super('Fairness start was cancelled');
    this.name = 'FairnessCancelledError';
  }
}

export class FairnessStateBusyError extends FairnessCancelledError {
  constructor() {
    super();
    this.message = 'Another Fairness operation is active in another tab';
    this.name = 'FairnessStateBusyError';
  }
}

export class FairnessStaleStateError extends FairnessCancelledError {
  constructor() {
    super();
    this.message = 'Fairness state changed in another tab';
    this.name = 'FairnessStaleStateError';
  }
}

export function getErrorMessage(error: unknown, fallback = DEFAULT_RECENT_ERROR): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function isCancellationError(error: unknown): boolean {
  return (
    error instanceof FairnessCancelledError ||
    error instanceof HeadlessSimulationCancelledError ||
    (error instanceof Error && error.name === 'HeadlessSimulationCancelledError')
  );
}

export function isWorkerPoolUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.name === 'WorkerPoolUnavailableError';
}

export function isFairnessInputError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.startsWith('Fairness group') || error.message.startsWith('Fairness member');
}
