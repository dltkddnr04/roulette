import type { ParticleRenderState } from './particle';
import { Particle } from './particle';

export class ParticleManager {
  private _particles: Particle[] = [];

  update(deltaTime: number) {
    // Particles expire in creation order. Compact only when a burst ends.
    let expired = 0;
    for (const particle of this._particles) {
      particle.update(deltaTime);
      if (particle.isDestroy) expired++;
    }
    if (expired) this._particles.splice(0, expired);
  }

  clear(): void {
    this._particles = [];
  }

  getRenderStates(borrow = false): readonly ParticleRenderState[] {
    if (borrow) return this._particles;
    return this._particles.map((particle) => particle.getRenderState());
  }

  shot(x: number, y: number) {
    for (let i = 0; i < 200; i++) {
      this._particles.push(new Particle(x, y));
    }
  }
}
