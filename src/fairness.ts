// Public Fair API. The domain, event codec and projection remain independent
// of browser storage, worker availability and the simulation coordinator.

export { createFairnessExport, validateFairnessEvent, validateFairnessExport } from './fairness/codec';
export * from './fairness/model';
export * from './fairness/policy';
export {
  applyFairnessEvent,
  applyFairnessEvents,
  type FairnessEventApplyOptions,
  getCurrentEpoch,
  projectFairnessEvents,
} from './fairness/projection';
export * from './fairness/readModel';

let fallbackIdCounter = 0;

export function createFairnessId(prefix = 'fair'): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject) {
    try {
      const values = new Uint32Array(4);
      cryptoObject.getRandomValues(values);
      return `${prefix}-${[...values].map((value) => value.toString(16).padStart(8, '0')).join('')}`;
    } catch {
      // The timestamp/counter fallback below keeps IDs unique enough for a local event log.
    }
  }
  fallbackIdCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${fallbackIdCounter.toString(36)}`;
}

export function createFairnessCandidateSeed(): string {
  return createFairnessId('seed');
}
