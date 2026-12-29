import type { VectorLike } from './types/VectorLike';
import { rad } from './utils/utils';

const lifetime = 3000;

export type ParticleRenderState = Readonly<{
  x: number;
  y: number;
  color: string;
  alpha: number;
}>;

export class Particle implements ParticleRenderState {
  private _elapsed: number = 0;
  readonly position: VectorLike;
  readonly force: VectorLike;
  readonly color: string;
  isDestroy: boolean = false;

  constructor(x: number, y: number) {
    this.position = { x, y };

    const force = Math.random() * 250;
    const ang = rad(90 * Math.random() - 180);
    const fx = Math.cos(ang) * force;
    const fy = Math.sin(ang) * force;
    this.color = `hsl(${Math.random() * 360} 50% 50%)`;
    this.force = { x: fx, y: fy };
  }

  update(deltaTime: number) {
    this._elapsed += deltaTime;
    const scale = deltaTime / 100;
    this.position.x += this.force.x * scale;
    this.position.y += this.force.y * scale;
    this.force.y += (10 * deltaTime) / 100;
    if (this._elapsed > lifetime) {
      this.isDestroy = true;
    }
  }

  get x(): number {
    return this.position.x;
  }
  get y(): number {
    return this.position.y;
  }
  get alpha(): number {
    return 1 - (this._elapsed / lifetime) ** 2;
  }

  getRenderState(): ParticleRenderState {
    return {
      x: this.position.x,
      y: this.position.y,
      color: this.color,
      alpha: this.alpha,
    };
  }
}
