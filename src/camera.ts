import { initialZoom, zoomThreshold } from './data/constants';
import type { CameraZone, StageDef } from './data/maps';
import type { MarbleRenderState } from './types/MarbleRenderState.type';
import type { VectorLike } from './types/VectorLike';

const REFERENCE_FRAME_TIME = 1000 / 60;
const MAX_CAMERA_DELTA_TIME = 100;

const FRAME_PADDING_RATIO = 0.15;
const FRAME_MARBLE_MARGIN = 0.5;
const MIN_FRAME_ZOOM = 0.6;
const FRAME_RELEASE_ZOOM = 0.35;
const SWITCH_DELAY_MS = 20 * REFERENCE_FRAME_TIME;
const SWITCH_BLEND_MS = 36 * REFERENCE_FRAME_TIME;
const FOCUS_BLEND_MS = 40 * REFERENCE_FRAME_TIME;
const ZONE_BLEND_MS = 60 * REFERENCE_FRAME_TIME;

type Pair = { target: MarbleRenderState; rival?: MarbleRenderState };
type PairIds = { target: number; rival?: number };
type View = { position: VectorLike; zoom: number };

export function focusIntensity({ camera }: StageDef, { x, y }: VectorLike): number {
  if (!camera.zoomZones?.length) return Math.max(0, 1 - Math.abs(camera.zoomTriggerY - y) / zoomThreshold);

  let best = 0;
  for (const zone of camera.zoomZones) {
    if (zone.w <= 0 || zone.h <= 0) continue;
    const distance = Math.max((Math.abs(x - zone.x) * 2) / zone.w, (Math.abs(y - zone.y) * 2) / zone.h);
    best = Math.max(best, 1 - distance);
  }
  return best;
}

function smoothstep(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

function blend(from: View, to: View, amount: number): View {
  return {
    position: {
      x: from.position.x + (to.position.x - from.position.x) * amount,
      y: from.position.y + (to.position.y - from.position.y) * amount,
    },
    zoom: from.zoom + (to.zoom - from.zoom) * amount,
  };
}

function samePair(ids: PairIds | null, pair: Pair): boolean {
  return ids?.target === pair.target.id && ids.rival === pair.rival?.id;
}

export class Camera {
  private _position: VectorLike = { x: 0, y: 0 };
  private _targetPosition: VectorLike = { x: 0, y: 0 };
  private _zoom: number = 1;
  private _targetZoom: number = 1;
  private _locked = false;
  private _shouldFollowMarbles = false;
  private _zone: CameraZone | null = null;
  private _zoneWeight = 0;
  private _focusWeight = 0;
  private _shown: PairIds | null = null;
  private _pending: PairIds | null = null;
  private _pendingMs = 0;
  private _switchFrom: View | null = null;
  private _switchMs = 0;

  get zoom(): number {
    return this._zoom;
  }

  get x(): number {
    return this._position.x;
  }

  get y(): number {
    return this._position.y;
  }

  get position(): VectorLike {
    return { x: this._position.x, y: this._position.y };
  }

  setTargetPosition(v: VectorLike): void {
    this._targetPosition = { x: v.x, y: v.y };
  }

  setTargetZoom(v: number): void {
    this._targetZoom = v;
  }

  lock(v: boolean) {
    this._locked = v;
  }

  startFollowingMarbles() {
    this._shouldFollowMarbles = true;
  }

  initializePosition(center?: VectorLike, zoom?: number) {
    const x = center?.x ?? 12.95;
    const y = center?.y ?? 2;
    const z = zoom ?? 1;

    this._position = { x, y };
    this._targetPosition = { x, y };
    this._zoom = z;
    this._targetZoom = z;
    this._shouldFollowMarbles = false;
    this._locked = false;
    this._zone = null;
    this._zoneWeight = this._focusWeight = 0;
    this._shown = this._pending = null;
    this._switchFrom = null;
    this._pendingMs = this._switchMs = 0;
  }

  update({
    marbleRenderStates,
    stage,
    viewSize,
    targetIndex,
    deltaTime,
  }: {
    marbleRenderStates: MarbleRenderState[];
    stage: StageDef;
    viewSize: VectorLike;
    targetIndex: number;
    deltaTime: number;
  }) {
    const dt = Math.min(Math.max(deltaTime, 0), MAX_CAMERA_DELTA_TIME);
    if (!this._locked && this._shouldFollowMarbles) {
      if (marbleRenderStates.length) {
        const index = marbleRenderStates[targetIndex] ? targetIndex : 0;
        const pair = this._pickPair(
          {
            target: marbleRenderStates[index],
            rival: marbleRenderStates[index + 1] ?? marbleRenderStates[index - 1],
          },
          marbleRenderStates,
          dt
        );
        const view = this._framePair(pair, stage, viewSize, dt);
        this.setTargetPosition(view.position);
        this.setTargetZoom(view.zoom);
      } else {
        this.setTargetZoom(1);
      }
    }

    // Use wall time only for the camera. Physics keeps its full time budget.
    this._position.x = this._interpolation(this.x, this._targetPosition.x, 10, dt);
    this._position.y = this._interpolation(this.y, this._targetPosition.y, 10, dt);
    this._zoom = this._interpolation(this._zoom, this._targetZoom, 10, dt);
  }

  /** Interpolated render objects are recreated each frame. Track the pair by id. */
  private _pickPair(current: Pair, marbles: MarbleRenderState[], dt: number): Pair {
    const shown = this._shown;
    if (samePair(shown, current)) {
      this._pending = null;
      return current;
    }

    if (!samePair(this._pending, current)) {
      this._pending = { target: current.target.id, rival: current.rival?.id };
      this._pendingMs = 0;
    }
    this._pendingMs += dt;
    if (shown && this._pendingMs < SWITCH_DELAY_MS) {
      const target = marbles.find((m) => m.id === shown.target);
      const rival = shown.rival === undefined ? undefined : marbles.find((m) => m.id === shown.rival);
      if (target && (rival || shown.rival === undefined)) return { target, rival };
    }
    if (shown) {
      this._switchFrom = { position: this._targetPosition, zoom: this._targetZoom };
      this._switchMs = 0;
    }
    this._shown = this._pending;
    this._pending = null;
    return current;
  }

  private _framePair(pair: Pair, stage: StageDef, viewSize: VectorLike, dt: number): View {
    const target = pair.target.position;
    const rival = pair.rival?.position;
    const targetIntensity = focusIntensity(stage, target);
    const rivalIntensity = rival ? focusIntensity(stage, rival) : 0;
    const intensity = Math.max(targetIntensity, rivalIntensity);
    const fitZoom = rival
      ? Math.min(
          (viewSize.x * (0.5 - FRAME_PADDING_RATIO)) / (Math.abs(rival.x - target.x) / 2 + FRAME_MARBLE_MARGIN),
          (viewSize.y * (0.5 - FRAME_PADDING_RATIO)) / (Math.abs(rival.y - target.y) / 2 + FRAME_MARBLE_MARGIN)
        )
      : 0;
    const focusStep = dt / FOCUS_BLEND_MS;
    this._focusWeight =
      rivalIntensity > targetIntensity
        ? Math.min(1, this._focusWeight + focusStep)
        : Math.max(0, this._focusWeight - focusStep);

    let view = this._frameView(target, rival, fitZoom, intensity, viewSize);
    if (rival && this._focusWeight > 0) {
      view = blend(view, this._frameView(rival, target, fitZoom, intensity, viewSize), smoothstep(this._focusWeight));
    }
    const zone = stage.camera.cameraZones?.find(
      (z) => z.w > 0 && z.h > 0 && Math.abs(target.x - z.x) <= z.w / 2 && Math.abs(target.y - z.y) <= z.h / 2
    );
    if (zone) this._zone = zone;
    const zoneStep = dt / ZONE_BLEND_MS;
    this._zoneWeight = zone ? Math.min(1, this._zoneWeight + zoneStep) : Math.max(0, this._zoneWeight - zoneStep);
    if (this._zone && this._zoneWeight > 0) {
      const zoom = Math.min(viewSize.x / this._zone.w, viewSize.y / this._zone.h);
      view = blend(view, { position: this._zone, zoom }, smoothstep(this._zoneWeight) * (1 - intensity));
    } else this._zone = null;

    if (this._switchFrom) {
      this._switchMs += dt;
      view = blend(this._switchFrom, view, smoothstep(this._switchMs / SWITCH_BLEND_MS));
      if (this._switchMs >= SWITCH_BLEND_MS) this._switchFrom = null;
    }
    return view;
  }

  /**
   * subject 를 주인공으로 other 와 함께 담는 화면.
   * 두 구슬을 같이 담는 정도는 줌아웃 한계를 넘어 멀어질수록 줄어 subject 만 따라가는 쪽으로 넘어간다
   */
  private _frameView(
    subject: VectorLike,
    other: VectorLike | undefined,
    fitZoom: number,
    intensity: number,
    viewSize: VectorLike
  ): View {
    let position = subject;
    let zoom = 1;
    if (other) {
      const frame = smoothstep((fitZoom - FRAME_RELEASE_ZOOM) / (MIN_FRAME_ZOOM - FRAME_RELEASE_ZOOM));
      position = {
        x: subject.x + ((other.x - subject.x) / 2) * frame,
        y: subject.y + ((other.y - subject.y) / 2) * frame,
      };
      zoom = 1 + (Math.max(MIN_FRAME_ZOOM, Math.min(1, fitZoom)) - 1) * frame;
    }
    // 연출이 없으면 둘이 들어오게 줌아웃만 하고, 연출이 세지면 둘이 다 안 들어오더라도 줌인한다
    zoom = Math.max(zoom, intensity * 4);

    // 줌인하느라 둘이 한 화면에 안 들어가면 subject 가 화면 안에 남도록 그쪽으로 당긴다.
    // 연출 강도 0.25 까지 서서히 당겨 연출이 시작될 때 화면이 튀지 않게 한다
    if (intensity > 0) {
      const hx = Math.max(0, (viewSize.x * (0.5 - FRAME_PADDING_RATIO)) / zoom - FRAME_MARBLE_MARGIN);
      const hy = Math.max(0, (viewSize.y * (0.5 - FRAME_PADDING_RATIO)) / zoom - FRAME_MARBLE_MARGIN);
      const cx = Math.min(subject.x + hx, Math.max(subject.x - hx, position.x));
      const cy = Math.min(subject.y + hy, Math.max(subject.y - hy, position.y));
      const pull = Math.min(1, intensity * 4);
      position = { x: position.x + (cx - position.x) * pull, y: position.y + (cy - position.y) * pull };
    }
    return { position, zoom };
  }

  private _interpolation(current: number, target: number, delta: number, deltaTime: number) {
    const d = target - current;
    if (Math.abs(d) < 1 / initialZoom) {
      return target;
    }

    const factor = 1 - (1 - 1 / delta) ** (deltaTime / REFERENCE_FRAME_TIME);
    return current + d * factor;
  }

  renderScene(
    ctx: CanvasRenderingContext2D,
    callback: (ctx: CanvasRenderingContext2D) => void,
    viewportSize?: VectorLike
  ) {
    const zoomFactor = initialZoom * 2 * this._zoom;
    const viewportWidth = viewportSize?.x ?? ctx.canvas.width;
    const viewportHeight = viewportSize?.y ?? ctx.canvas.height;
    ctx.save();
    ctx.translate(-this.x * this._zoom, -this.y * this._zoom);
    ctx.scale(this.zoom, this.zoom);
    ctx.translate(viewportWidth / zoomFactor, viewportHeight / zoomFactor);
    callback(ctx);
    ctx.restore();
  }
}
