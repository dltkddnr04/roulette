import type { Marble } from '../marble';
import type { MapEntityRenderState } from '../types/MapEntity.type';
import type { MarbleRenderState } from '../types/MarbleRenderState.type';
import { interpolateTransform, type Transform } from '../utils/interpolation';

/** Borrowed frames may be reused on the next render. Owned frames remain independent. */
export function interpolateMarbles(
  marbles: readonly Marble[],
  previousTransforms: readonly Transform[],
  currentTransforms: readonly Transform[],
  live: MarbleRenderState[],
  alpha: number,
  borrow: boolean
): MarbleRenderState[] {
  const frames = borrow ? live : [];
  frames.length = marbles.length;
  for (let i = 0; i < marbles.length; i++) {
    const marble = marbles[i];
    const current = currentTransforms[marble.id] ?? marble.getSimulationPosition();
    const previous = previousTransforms[marble.id] ?? current;
    frames[i] = borrow
      ? marble.getLiveRenderState(previous, current, alpha)
      : marble.getRenderState(interpolateTransform(previous, current, alpha));
  }
  return frames;
}

/** Match obstacles by id after a breakable obstacle shifts array indices. */
export function interpolateEntities(
  previousEntities: readonly Readonly<MapEntityRenderState>[],
  currentEntities: readonly Readonly<MapEntityRenderState>[],
  live: MapEntityRenderState[],
  moving: MapEntityRenderState[],
  alpha: number,
  borrow: boolean
): MapEntityRenderState[] {
  let byId: Map<number, Readonly<MapEntityRenderState>> | undefined;
  const frames = borrow ? live : [];
  frames.length = currentEntities.length;
  for (let index = 0; index < currentEntities.length; index++) {
    const entity = currentEntities[index];
    let previous: Readonly<MapEntityRenderState> | undefined = previousEntities[index];
    if (previous?.id !== entity.id) {
      byId ??= new Map(previousEntities.map((item) => [item.id, item]));
      previous = byId.get(entity.id);
    }
    if (
      previous === entity ||
      !previous ||
      (previous.x === entity.x && previous.y === entity.y && previous.angle === entity.angle)
    ) {
      frames[index] = borrow ? entity : { ...entity };
      continue;
    }

    // Never write into the frozen static physics snapshots.
    let frame = borrow ? moving[index] : undefined;
    if (!frame || frame.id !== entity.id || frame.shape !== entity.shape) {
      frame = { ...entity };
      if (borrow) moving[index] = frame;
    }
    interpolateTransform(previous, entity, alpha, frame);
    frames[index] = frame;
  }
  return frames;
}
