import type { StageDef } from './data/maps';
import { ProgressMap } from './progressMap';
import type { MarbleRenderState } from './types/MarbleRenderState.type';
import type { VectorLike } from './types/VectorLike';

const SAMPLE_INTERVAL_MS = 50;
const SMOOTHING_MS = 400;
const PASS_MARGIN = 0.25;

/**
 * Live ranks are estimates. Never reorder the simulation array, whose order
 * determines random draws, impacts, and the order of simultaneous finishes.
 * Sample on the physics clock so a reconnect and a live frame see the same race.
 */
export class RaceStandings {
  private generation = -1;
  private lastSample = 0;
  private readonly order: number[] = [];
  private readonly scores: number[] = [];
  private readonly ranks: number[] = [];
  private readonly display: MarbleRenderState[] = [];

  update(
    stage: StageDef,
    generation: number,
    elapsedMs: number,
    active: readonly { readonly id: number }[],
    positions: readonly Readonly<VectorLike>[]
  ): void {
    const first = generation !== this.generation;
    const changed = this.order.length !== active.length;
    if (!first && !changed && elapsedMs - this.lastSample < SAMPLE_INTERVAL_MS) return;

    const { order, ranks } = this;
    const scores = this.scores;
    const alpha = 1 - Math.exp(-(elapsedMs - this.lastSample) / SMOOTHING_MS);
    this.lastSample = elapsedMs;
    this.generation = generation;

    if (first) {
      order.length = scores.length = ranks.length = 0;
      for (const marble of active) order.push(marble.id);
    } else if (changed) {
      // Only finishers can leave the field within a generation.
      ranks.fill(-1);
      for (const marble of active) ranks[marble.id] = 0;
      let remaining = 0;
      for (const id of order) if (ranks[id] !== -1) order[remaining++] = id;
      order.length = remaining;
    }

    if (order.length <= 1) this.display.length = 0;
    if (order.length > 1) {
      const map = ProgressMap.for(stage);
      for (const id of order) {
        const position = positions[id];
        const distance = map.distanceAt(position.x, position.y);
        scores[id] = first ? distance : scores[id] + alpha * (distance - scores[id]);
      }
      if (first) {
        order.sort((a, b) => scores[a] - scores[b] || positions[b].y - positions[a].y || a - b);
      } else {
        // Keep the previous order until a challenger is clearly ahead.
        for (let i = 1; i < order.length; i++) {
          const id = order[i];
          let j = i;
          while (j > 0 && scores[id] + PASS_MARGIN < scores[order[j - 1]]) {
            const previous = order[j - 1];
            order[j] = previous;
            if (!changed) ranks[previous] = j;
            j--;
          }
          if (j !== i) {
            order[j] = id;
            if (!changed) ranks[id] = j;
          }
        }
      }
    }
    if (first || changed) {
      // 생성 또는 완주로 배열이 바뀌면 전체 순위를 다시 기록한다.
      for (let i = 0; i < order.length; i++) ranks[order[i]] = i;
    }
  }

  idAt(rank: number): number | undefined {
    return this.order[rank];
  }

  forDisplay(generation: number, marbles: MarbleRenderState[]): MarbleRenderState[] {
    if (generation !== this.generation || marbles.length !== this.order.length || marbles.length < 2) return marbles;
    this.display.length = marbles.length;
    for (const marble of marbles) this.display[this.ranks[marble.id]] = marble;
    return this.display;
  }
}
