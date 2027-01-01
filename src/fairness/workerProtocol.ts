import type { HeadlessSimulationRequest } from '../headlessSimulation';

export type WorkerSetup = Omit<HeadlessSimulationRequest, 'seed'>;

export type WorkerMessage =
  | Readonly<{
      type: 'configurePlan';
      planId: string;
      requestWithoutSeed: WorkerSetup;
    }>
  | Readonly<{
      type: 'run';
      jobId: string;
      request: HeadlessSimulationRequest;
      stepLimit: number;
    }>
  | Readonly<{
      type: 'run';
      jobId: string;
      planId: string;
      seed: HeadlessSimulationRequest['seed'];
      attemptIndex?: number;
      stepLimit: number;
    }>
  | Readonly<{ type: 'cancel'; jobId: string }>
  | Readonly<{ type: 'dropPlan'; planId: string }>;

export type WorkerResponse =
  | Readonly<{ type: 'ready' }>
  | Readonly<{ type: 'initError'; message: string }>
  | Readonly<{ type: 'planReady'; planId: string }>
  | Readonly<{ type: 'result'; jobId: string; finishedMarbleIds: readonly number[] }>
  | Readonly<{ type: 'cancelled'; jobId: string }>
  | Readonly<{ type: 'simulationError'; jobId: string; message: string }>
  | Readonly<{ type: 'fatal'; jobId?: string; message: string }>;

export type WorkerJobResponse = Extract<WorkerResponse, { jobId: string }>;

function isFinishOrder(value: unknown): value is readonly number[] {
  if (!Array.isArray(value)) return false;
  // Array.every skips holes in a sparse structured clone.
  for (const id of value) if (!Number.isSafeInteger(id) || id < 0) return false;
  return true;
}

export function isWorkerResponse(value: unknown): value is WorkerResponse {
  if (typeof value !== 'object' || value === null) return false;
  const data = value as Record<string, unknown>;
  switch (data.type) {
    case 'ready':
      return true;
    case 'initError':
      return typeof data.message === 'string';
    case 'planReady':
      return typeof data.planId === 'string';
    case 'fatal':
      return (data.jobId === undefined || typeof data.jobId === 'string') && typeof data.message === 'string';
    case 'result':
      return typeof data.jobId === 'string' && isFinishOrder(data.finishedMarbleIds);
    case 'cancelled':
      return typeof data.jobId === 'string';
    case 'simulationError':
      return typeof data.jobId === 'string' && typeof data.message === 'string';
    default:
      return false;
  }
}
