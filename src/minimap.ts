import { initialZoom } from './data/constants';
import type { StageDef } from './data/maps';
import type { RenderParameters } from './rouletteRenderer';
import type { ColorTheme } from './types/ColorTheme';
import type { MapEntityRenderState } from './types/MapEntity.type';
import type { MarbleRenderState } from './types/MarbleRenderState.type';
import type { Rect } from './types/rect.type';
import type { VectorLike } from './types/VectorLike';
import type { UIObject } from './UIObject';
import { bound } from './utils/bound.decorator';

export const MINIMAP_SCALE = 4;
const MINIMAP_UNITS = 26;
const MARBLE_COLOR_GROUPS = 36;
const HUE_STEP = 360 / MARBLE_COLOR_GROUPS;
const GROUP_COLORS = Array.from({ length: MARBLE_COLOR_GROUPS }, (_, i) => `hsl(${(i + 0.5) * HUE_STEP} 100% 70%)`);
/** 미니맵은 좌측에 세로로 긴 스트립이다. 다른 HUD가 피해가려면 이 값이 필요하다 */
export const MINIMAP_INSET = 10;
export const MINIMAP_WIDTH = MINIMAP_UNITS * MINIMAP_SCALE;

export class Minimap implements UIObject {
  private ctx!: CanvasRenderingContext2D;
  private scale = 0;
  private rangeStage: StageDef | null = null;
  private range = { minX: 0, maxX: MINIMAP_UNITS };
  private readonly groups: MarbleRenderState[][] = Array.from({ length: MARBLE_COLOR_GROUPS }, () => []);

  private _onViewportChangeHandler: ((pos?: VectorLike) => void) | null = null;
  private boundingBox: Rect;

  constructor() {
    this.boundingBox = {
      x: MINIMAP_INSET,
      y: MINIMAP_INSET,
      w: MINIMAP_WIDTH,
      h: 0,
    };
  }

  getBoundingBox(): Rect | null {
    return this.boundingBox;
  }

  onViewportChange(callback: (pos?: VectorLike) => void) {
    this._onViewportChangeHandler = callback;
  }

  update(): void {
    // nothing to do
  }

  @bound
  onMouseMove(e?: { x: number; y: number }) {
    if (!e) {
      this._onViewportChangeHandler?.();
      return;
    }
    if (this.scale <= 0) return;
    this._onViewportChangeHandler?.({
      x: e.x / this.scale + this.range.minX,
      y: e.y / this.scale,
    });
  }

  private updateRange(stage: StageDef) {
    if (stage === this.rangeStage) return;
    this.rangeStage = stage;
    let minX = 0;
    let maxX = MINIMAP_UNITS;
    const include = (x: number) => {
      if (!Number.isFinite(x)) return;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    };
    for (const entity of stage.entities ?? []) {
      const { x } = entity.position;
      const { shape } = entity;
      const rotating = entity.type === 'kinematic' && Boolean(entity.props.angularVelocity);
      switch (shape.type) {
        case 'box': {
          // 고정 상자는 실제 가로 폭, 회전 상자는 모서리의 회전 반경을 사용한다.
          const reach = rotating
            ? Math.hypot(shape.halfWidth, shape.halfHeight)
            : Math.abs(shape.halfWidth * Math.cos(shape.rotation)) +
              Math.abs(shape.halfHeight * Math.sin(shape.rotation));
          include(x - reach);
          include(x + reach);
          break;
        }
        case 'circle':
          include(x - shape.radius);
          include(x + shape.radius);
          break;
        case 'polyline':
          for (const [px, py] of shape.points) {
            if (rotating) {
              const reach = Math.hypot(px, py);
              include(x - reach);
              include(x + reach);
            } else {
              include(x + px);
            }
          }
          break;
      }
    }
    this.range = { minX: Math.floor(minX), maxX: Math.ceil(maxX) };
  }

  render(ctx: CanvasRenderingContext2D, params: RenderParameters, width: number, height: number) {
    if (!ctx) return;
    const { stage } = params;
    if (!stage) return;
    this.updateRange(stage);
    const units = this.range.maxX - this.range.minX;
    const goalY = stage.finish.y;
    const maxHeight = Math.max(0, height - MINIMAP_INSET * 2);
    const maxWidth = Math.max(0, Math.min(MINIMAP_WIDTH, width - MINIMAP_INSET * 2));
    this.scale = Number.isFinite(goalY) && goalY > 0 ? Math.min(MINIMAP_SCALE, maxHeight / goalY, maxWidth / units) : 0;
    this.boundingBox.w = units * this.scale;
    this.boundingBox.h = this.scale > 0 ? goalY * this.scale : 0;
    if (this.scale <= 0) return;

    this.ctx = ctx;
    ctx.save();
    ctx.fillStyle = params.theme.minimapBackground;
    ctx.translate(MINIMAP_INSET, MINIMAP_INSET);
    ctx.scale(this.scale, this.scale);
    ctx.translate(-this.range.minX, 0);
    ctx.fillRect(this.range.minX, 0, units, goalY);
    ctx.beginPath();
    ctx.rect(this.range.minX, 0, units, goalY);
    ctx.clip();

    this.ctx.lineWidth = 3 / (params.camera.zoom + initialZoom);
    this.drawEntities(params.entities, params.theme);
    this.drawMarbles(params);
    this.drawViewport(params);

    ctx.restore();
    ctx.save();
    ctx.strokeStyle = 'green';
    ctx.lineWidth = 1;
    ctx.strokeRect(this.boundingBox.x, this.boundingBox.y, this.boundingBox.w, this.boundingBox.h);
    ctx.restore();
  }

  private drawViewport(params: RenderParameters) {
    this.ctx.save();
    const { camera, size } = params;
    const zoom = camera.zoom * initialZoom;
    const w = size.x / zoom;
    const h = size.y / zoom;
    this.ctx.strokeStyle = params.theme.minimapViewport;
    this.ctx.lineWidth = 1 / zoom;
    this.ctx.strokeRect(camera.x - w / 2, camera.y - h / 2, w, h);
    this.ctx.restore();
  }

  private drawEntities(entities: MapEntityRenderState[], theme: ColorTheme) {
    entities.forEach((entity) => {
      this.ctx.save();
      this.ctx.fillStyle = entity.shape.color ?? theme.entity[entity.shape.type].fill;
      this.ctx.strokeStyle = entity.shape.color ?? theme.entity[entity.shape.type].outline;
      this.ctx.translate(entity.x, entity.y);
      this.ctx.rotate(entity.angle);

      const shape = entity.shape;
      switch (shape.type) {
        case 'box': {
          const w = shape.halfWidth * 2;
          const h = shape.halfHeight * 2;
          this.ctx.rotate(shape.rotation);
          this.ctx.fillRect(-w / 2, -h / 2, w, h);
          break;
        }
        case 'circle':
          this.ctx.beginPath();
          this.ctx.arc(0, 0, shape.radius, 0, Math.PI * 2, false);
          this.ctx.stroke();
          break;
        case 'polyline':
          if (shape.points.length > 0) {
            this.ctx.beginPath();
            this.ctx.moveTo(shape.points[0][0], shape.points[0][1]);
            for (let i = 1; i < shape.points.length; i++) {
              this.ctx.lineTo(shape.points[i][0], shape.points[i][1]);
            }
            this.ctx.stroke();
          }
          break;
      }
      this.ctx.restore();
    });
  }

  private drawMarbles({ marbles, stage }: RenderParameters) {
    const groups = this.groups;
    for (const marble of marbles) {
      const { x, y } = marble.position;
      const radius = marble.size;
      if (
        !Number.isFinite(marble.hue) ||
        x + radius < this.range.minX ||
        x - radius > this.range.maxX ||
        y + radius < 0 ||
        y - radius > stage.finish.y
      )
        continue;
      const hue = ((marble.hue % 360) + 360) % 360;
      groups[Math.floor(hue / HUE_STEP)].push(marble);
    }
    groups.forEach((group, i) => {
      if (group.length === 0) return;
      this.ctx.fillStyle = GROUP_COLORS[i];
      this.ctx.beginPath();
      for (const marble of group) {
        const { x, y } = marble.position;
        this.ctx.moveTo(x + marble.size, y);
        this.ctx.arc(x, y, marble.size, 0, Math.PI * 2);
      }
      this.ctx.fill();
      group.length = 0;
    });
  }
}
