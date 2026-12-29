import type { StageDef } from './data/maps';
import { ProgressMap } from './progressMap';

// The worker imports only the grid implementation, never the warm-up helper.
const scope = self as unknown as {
  onmessage: (event: MessageEvent<StageDef>) => void;
  postMessage: (message: unknown, transfer: Transferable[]) => void;
};
scope.onmessage = (event) => {
  const grid = ProgressMap.for(event.data).toGrid();
  scope.postMessage(grid, [grid.dist.buffer]);
};
