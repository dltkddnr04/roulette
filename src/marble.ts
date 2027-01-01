import { MARBLE_RENDER_DIAMETER, Skills, STUCK_DELAY } from './data/constants';
import type { IPhysics } from './IPhysics';
import type { MarblePresentationState, MarbleRenderState } from './types/MarbleRenderState.type';
import type { VectorLike } from './types/VectorLike';
import { interpolateTransform, type Transform } from './utils/interpolation';
import type { RandomSource } from './utils/random';

export class Marble {
  readonly name: string;
  readonly weight: number;
  readonly hue: number;
  readonly id: number;

  impact = 0;
  skill: Skills = Skills.None;
  isActive = false;

  private _skillRate = 0.0005;
  private _coolTime = 5000;
  private _maxCoolTime = 5000;
  private _stuckTime = 0;
  private liveFrame?: MarbleRenderState & { position: Transform; impact: number; coolTime: number };
  private lastPosition: VectorLike = { x: 0, y: 0 };

  private physics: IPhysics;
  private readonly randomSource: RandomSource;

  get position(): Transform | undefined {
    return this.physics.getMarblePosition(this.id);
  }

  get x(): number {
    return this.requirePosition().x;
  }

  get y(): number {
    return this.requirePosition().y;
  }

  constructor(
    physics: IPhysics,
    order: number,
    max: number,
    spawnPosition: VectorLike,
    randomSource: RandomSource,
    name?: string,
    weight: number = 1
  ) {
    this.name = name || `M${order}`;
    this.weight = weight;
    this.physics = physics;
    this.randomSource = randomSource;

    this._maxCoolTime = 1000 + (1 - this.weight) * 4000;
    this._coolTime = this._maxCoolTime * this.randomSource.next();
    this._skillRate = 0.2 * this.weight;

    this.hue = (360 / max) * order;
    this.id = order;

    physics.createMarble(order, spawnPosition.x, spawnPosition.y);
  }

  getSimulationPosition(target?: Transform, readAngle = true): Transform {
    return this.requirePosition(target, readAngle);
  }

  getRenderState(position: Transform): MarbleRenderState {
    return {
      id: this.id,
      name: this.name,
      hue: this.hue,
      size: MARBLE_RENDER_DIAMETER,
      impact: this.impact,
      coolTime: this._coolTime,
      maxCoolTime: this._maxCoolTime,
      position,
    };
  }

  /** The synchronous renderer borrows this marble's frame until the next paint. */
  getLiveRenderState(previous: Transform, current: Transform, alpha: number): MarbleRenderState {
    if (!this.liveFrame) {
      const position = interpolateTransform(previous, current, alpha);
      this.liveFrame = this.getRenderState(position);
    } else {
      this.liveFrame.impact = this.impact;
      this.liveFrame.coolTime = this._coolTime;
      interpolateTransform(previous, current, alpha, this.liveFrame.position);
    }
    return this.liveFrame;
  }

  getPresentationState(): MarblePresentationState {
    return {
      id: this.id,
      name: this.name,
      hue: this.hue,
    };
  }

  private requirePosition(target?: Transform, readAngle = true): Transform {
    const position = this.physics.getMarblePosition(this.id, target, readAngle);
    if (!position) {
      throw new Error(`Marble ${this.id} has no physics body`);
    }
    return position;
  }

  update(deltaTime: number, skillsEnabled = true, position = this.requirePosition()) {
    const dx = position.x - this.lastPosition.x;
    const dy = position.y - this.lastPosition.y;
    if (this.isActive && dx * dx + dy * dy < 0.00001) {
      this._stuckTime += deltaTime;

      if (this._stuckTime > STUCK_DELAY) {
        this.physics.shakeMarble(this.id);
        this._stuckTime = 0;
      }
    } else {
      this._stuckTime = 0;
    }
    this.lastPosition.x = position.x;
    this.lastPosition.y = position.y;

    this.skill = Skills.None;
    if (this.impact) {
      this.impact = Math.max(0, this.impact - deltaTime);
    }
    if (!this.isActive) return;
    if (skillsEnabled) {
      this._updateSkillInformation(deltaTime);
    }
  }

  private _updateSkillInformation(deltaTime: number) {
    if (this._coolTime > 0) {
      this._coolTime -= deltaTime;
    }

    if (this._coolTime <= 0) {
      this.skill = this.randomSource.next() < this._skillRate ? Skills.Impact : Skills.None;
      this._coolTime = this._maxCoolTime;
    }
  }
}
