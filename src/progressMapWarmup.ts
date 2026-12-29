import type { StageDef } from './data/maps';
import { type ProgressGrid, ProgressMap } from './progressMap';

// Only the currently requested stage is warmed. A lookup through ProgressMap.for
// remains authoritative if it happens before the worker finishes.
let active: { stage: StageDef; worker: Worker; timeout: ReturnType<typeof setTimeout> } | undefined;

export function cancelProgressMapWarmup(): void {
  if (!active) return;
  const { worker, timeout } = active;
  active = undefined;
  clearTimeout(timeout);
  worker.onmessage = null;
  worker.onerror = null;
  worker.onmessageerror = null;
  worker.terminate();
}

/** Best effort. Unsupported or failed workers leave the synchronous cache path intact. */
export function warmProgressMap(stage: StageDef): void {
  if (active?.stage === stage) return;
  cancelProgressMapWarmup();
  if (ProgressMap.has(stage) || typeof Worker === 'undefined') return;

  let worker: Worker;
  try {
    worker = new Worker(new URL('./progressMapWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return;
  }

  const finish = () => {
    if (active?.worker === worker) cancelProgressMapWarmup();
  };
  active = { stage, worker, timeout: setTimeout(finish, 30_000) };
  worker.onmessage = (event: MessageEvent<ProgressGrid>) => {
    if (active?.worker !== worker) return;
    try {
      ProgressMap.installGrid(stage, event.data);
    } finally {
      finish();
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    finish();
  };
  worker.onmessageerror = finish;
  try {
    worker.postMessage(stage);
  } catch {
    finish();
  }
}
