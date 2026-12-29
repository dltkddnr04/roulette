import type { ParticleRenderState } from './particle';
import { ParticleManager } from './particleManager';
import { SkillEffect, type SkillEffectRenderState } from './skillEffect';
import type { VectorLike } from './types/VectorLike';

export type PresentationEffectsRenderState = Readonly<{
  skillEffects: readonly SkillEffectRenderState[];
  particles: readonly ParticleRenderState[];
}>;

export class PresentationEffects {
  private skillEffects: SkillEffect[] = [];
  private readonly particles = new ParticleManager();

  addImpact(position: VectorLike): void {
    this.skillEffects.push(new SkillEffect(position.x, position.y));
  }

  shot(width: number, height: number): void {
    this.particles.shot(width, height);
  }

  update(deltaTime: number): void {
    this.particles.update(deltaTime);
    let remaining = 0;
    for (const effect of this.skillEffects) {
      effect.update(deltaTime);
      if (!effect.isDestroy) this.skillEffects[remaining++] = effect;
    }
    this.skillEffects.length = remaining;
  }

  clear(): void {
    this.skillEffects = [];
    this.particles.clear();
  }

  /** Synchronous rendering can borrow particles until the next physics step. */
  getRenderState(borrowParticles = false): PresentationEffectsRenderState {
    return {
      skillEffects: this.skillEffects.map((effect) => effect.getRenderState()),
      particles: this.particles.getRenderStates(borrowParticles),
    };
  }
}
