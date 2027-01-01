import { type Box2DModule, loadBox2D } from './box2dModule';
import { MARBLE_PHYSICS_RADIUS } from './data/constants';
import type { StageDef } from './data/maps';
import type { IPhysics } from './IPhysics';
import { CURRENT_SIMULATION_RULESET, type SimulationRuleset } from './simulationRules';
import type { MapEntity, MapEntityRenderState } from './types/MapEntity.type';
import type { Transform } from './utils/interpolation';
import type { RandomSource } from './utils/random';

type MarbleBody = {
  body: Box2D.b2Body;
  position: Box2D.b2Vec2;
};

type PendingStageEntity = {
  entity: MapEntity;
  body: Box2D.b2Body;
  fixtureDef: Box2D.b2FixtureDef;
  nextPolylineSegment: number;
  fixtureCreated: boolean;
};

type StageLoadState = {
  entities: readonly MapEntity[];
  entityIndex: number;
  pendingEntity: PendingStageEntity | null;
};

export class Box2dPhysics implements IPhysics {
  private readonly randomSource: RandomSource;
  private Box2D!: Box2DModule;
  private world!: Box2D.b2World;
  private worldDestroyed = false;
  private lifecycleRevision = 0;
  private preparedDelta?: number;
  private ruleset: SimulationRuleset = CURRENT_SIMULATION_RULESET;

  // Objects created with new own WASM memory. Objects returned by a world
  // belong to Box2D, but their JS wrappers also need releasing on teardown.
  private borrowed!: Box2D.LeakMitigator;
  private scratch!: Box2D.b2Vec2;
  private marbleTemplate?: { bodyDef: Box2D.b2BodyDef; circleShape: Box2D.b2CircleShape };
  private marbleMap: (MarbleBody | undefined)[] = [];
  private marbleCleanupIndex = 0;
  private entities: {
    body: Box2D.b2Body;
    renderState: Readonly<MapEntityRenderState>;
    rotating: boolean;
    destroyOnContact: boolean;
  }[] = [];

  private stageLoadState: StageLoadState | null = null;

  private deleteCandidates: Box2D.b2Body[] = [];

  constructor(randomSource: RandomSource) {
    this.randomSource = randomSource;
  }

  async init(): Promise<void> {
    const revision = this.lifecycleRevision;
    const box2d = await loadBox2D();
    if (revision !== this.lifecycleRevision) return;
    this.Box2D = box2d;
    this.resetWorld();
  }

  clearMarbles(): void {
    this.clearMarblesBatch(Number.POSITIVE_INFINITY);
  }

  clearMarblesBatch(limit: number): boolean {
    const batch = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : Number.MAX_SAFE_INTEGER;
    let removed = 0;
    // Slots are dense shuffled spawn IDs. Skip already retired finishers
    // without materializing an array of string keys for each reset.
    while (this.marbleCleanupIndex < this.marbleMap.length) {
      const id = this.marbleCleanupIndex;
      if (this.marbleMap[id]) {
        if (removed === batch) return false;
        this.removeMarble(id);
        removed++;
      }
      this.marbleCleanupIndex++;
    }
    this.marbleCleanupIndex = 0;
    this.marbleMap.length = 0;
    return true;
  }

  private releaseMarbleWrappers(marble: MarbleBody): void {
    // DestroyBody frees the native body and fixture. Their JS wrappers are
    // separately cached by Emscripten and must be removed before pointers
    // can be reused by another world.
    this.Box2D.LeakMitigator.freeFromCache(marble.position);
    this.Box2D.LeakMitigator.freeFromCache(marble.body);
  }

  resetWorld(): void {
    this.dispose();
    this.borrowed = new this.Box2D.LeakMitigator();
    this.scratch = new this.Box2D.b2Vec2(0, 10);
    this.world = new this.Box2D.b2World(this.scratch);
    this.worldDestroyed = false;
  }

  dispose(): void {
    this.lifecycleRevision++;
    this.preparedDelta = undefined;
    if (this.marbleTemplate) {
      this.Box2D.destroy(this.marbleTemplate.bodyDef);
      this.Box2D.destroy(this.marbleTemplate.circleShape);
      this.marbleTemplate = undefined;
    }
    const pending = this.stageLoadState?.pendingEntity;
    if (pending) this.Box2D.destroy(pending.fixtureDef);
    this.stageLoadState = null;
    this.marbleCleanupIndex = 0;
    for (const marble of this.marbleMap) if (marble) this.releaseMarbleWrappers(marble);
    this.marbleMap = [];
    this.entities = [];
    this.deleteCandidates = [];
    if (this.world && !this.worldDestroyed) {
      this.Box2D.destroy(this.world);
      this.Box2D.destroy(this.scratch);
      this.borrowed.freeLeaked();
      this.worldDestroyed = true;
    }
  }

  loadStage(stage: StageDef): void {
    this.beginStageLoad(stage);
    while (!this.loadStageEntityBatch(Number.POSITIVE_INFINITY)) {
      // The unbounded compatibility API intentionally keeps its historical
      // synchronous behavior. Standby preparation uses bounded batches.
    }
  }

  beginStageLoad(stage: StageDef): void {
    this.resetWorld();
    this.stageLoadState = {
      entities: stage.entities ?? [],
      entityIndex: 0,
      pendingEntity: null,
    };
  }

  loadStageEntityBatch(limit: number): boolean {
    const state = this.stageLoadState;
    if (!state) return true;

    const batchSize = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : Number.MAX_SAFE_INTEGER;
    let work = 0;
    while (state.entityIndex < state.entities.length && work < batchSize) {
      if (!state.pendingEntity) state.pendingEntity = this.beginStageEntity(state.entities[state.entityIndex]);
      const pending = state.pendingEntity;

      if (pending.entity.shape.type === 'polyline') {
        const lastSegment = pending.entity.shape.points.length - 1;
        if (pending.nextPolylineSegment < lastSegment) {
          this.createPolylineFixture(pending);
          pending.nextPolylineSegment++;
          work++;
        }
        if (pending.nextPolylineSegment >= lastSegment) this.finishStageEntity(state, pending);
        continue;
      }

      if (!pending.fixtureCreated) {
        this.createSingleFixture(pending);
        pending.fixtureCreated = true;
        work++;
      }
      this.finishStageEntity(state, pending);
    }

    if (state.entityIndex >= state.entities.length && !state.pendingEntity) {
      this.stageLoadState = null;
      return true;
    }
    return false;
  }

  private beginStageEntity(entity: MapEntity): PendingStageEntity {
    const bodyTypes = {
      static: this.Box2D.b2_staticBody,
      kinematic: this.Box2D.b2_kinematicBody,
    } as const;

    const bodyDef = new this.Box2D.b2BodyDef();
    bodyDef.set_type(bodyTypes[entity.type]);
    const body = this.borrowed.recordLeak(this.world.CreateBody(bodyDef));
    this.Box2D.destroy(bodyDef);
    const fixtureDef = new this.Box2D.b2FixtureDef();
    fixtureDef.set_restitution(entity.props.restitution);
    return {
      entity,
      body,
      fixtureDef,
      nextPolylineSegment: 0,
      fixtureCreated: false,
    };
  }

  private createSingleFixture(pending: PendingStageEntity): void {
    const { entity, body, fixtureDef } = pending;
    switch (entity.shape.type) {
      case 'box': {
        const shape = new this.Box2D.b2PolygonShape();
        shape.SetAsBox(entity.shape.halfWidth, entity.shape.halfHeight, 0, entity.shape.rotation);
        fixtureDef.set_shape(shape);
        this.borrowed.recordLeak(body.CreateFixture(fixtureDef));
        this.Box2D.destroy(shape);
        break;
      }
      case 'circle': {
        const shape = new this.Box2D.b2CircleShape();
        shape.set_m_radius(entity.shape.radius);
        fixtureDef.set_shape(shape);
        this.borrowed.recordLeak(body.CreateFixture(fixtureDef));
        this.Box2D.destroy(shape);
        break;
      }
    }
  }

  private createPolylineFixture(pending: PendingStageEntity): void {
    if (pending.entity.shape.type !== 'polyline') return;
    const { points } = pending.entity.shape;
    const index = pending.nextPolylineSegment;
    const p1 = points[index];
    const p2 = points[index + 1];
    this.scratch.Set(p1[0], p1[1]);
    const v2 = new this.Box2D.b2Vec2(p2[0], p2[1]);
    const edge = new this.Box2D.b2EdgeShape();
    edge.SetTwoSided(this.scratch, v2);
    this.Box2D.destroy(v2);
    pending.fixtureDef.set_shape(edge);
    this.borrowed.recordLeak(pending.body.CreateFixture(pending.fixtureDef));
    this.Box2D.destroy(edge);
  }

  private finishStageEntity(state: StageLoadState, pending: PendingStageEntity): void {
    const { entity, body } = pending;
    this.Box2D.destroy(pending.fixtureDef);
    if (entity.props.angularVelocity !== undefined) body.SetAngularVelocity(entity.props.angularVelocity);
    this.scratch.Set(entity.position.x, entity.position.y);
    body.SetTransform(this.scratch, 0);
    this.entities.push({
      body,
      rotating: Boolean(entity.props.angularVelocity),
      renderState: Object.freeze({
        id: this.entities.length,
        x: entity.position.x,
        y: entity.position.y,
        angle: 0,
        shape: entity.shape,
      }),
      destroyOnContact: entity.props.destroyOnContact ?? false,
    });
    state.entityIndex++;
    state.pendingEntity = null;
  }

  clearEntities(): void {
    const pending = this.stageLoadState?.pendingEntity;
    if (pending) {
      this.Box2D.destroy(pending.fixtureDef);
      this.world.DestroyBody(pending.body);
    }
    this.stageLoadState = null;
    this.deleteCandidates.forEach((body) => {
      this.world.DestroyBody(body);
    });
    this.deleteCandidates = [];
    this.entities.forEach((entity) => {
      this.world.DestroyBody(entity.body);
    });
    this.entities = [];
  }

  createMarble(id: number, x: number, y: number): void {
    if (this.marbleMap[id]) {
      throw new Error(`Marble with id ${id} already exists`);
    }

    // CreateBody and CreateFixture copy their inputs. Only position and
    // density vary, so reuse one definition and shape per populated world.
    if (!this.marbleTemplate) {
      const circleShape = new this.Box2D.b2CircleShape();
      circleShape.set_m_radius(MARBLE_PHYSICS_RADIUS);
      const bodyDef = new this.Box2D.b2BodyDef();
      bodyDef.set_type(this.Box2D.b2_dynamicBody);
      this.marbleTemplate = { bodyDef, circleShape };
    }
    const { bodyDef, circleShape } = this.marbleTemplate;
    this.scratch.Set(x, y);
    bodyDef.set_position(this.scratch);

    const body = this.world.CreateBody(bodyDef);
    const fixture = body.CreateFixture(circleShape, 1 + this.randomSource.next());
    // The body owns the native fixture. Nothing reads its JS handle. Retire
    // just the wrapper now, preserving registration in the broad-phase tree.
    this.Box2D.LeakMitigator.freeFromCache(fixture);
    // Creating a disabled body here changes contact order in dense replays.
    body.SetAwake(false);
    body.SetEnabled(false);
    // GetPosition returns a reference to the body's transform, valid for
    // the life of the body. Avoid wrapping the same pointer on every read.
    // An interrupted batch may have already visited this ID.
    if (id < this.marbleCleanupIndex) this.marbleCleanupIndex = id;
    this.marbleMap[id] = { body, position: body.GetPosition() };
  }

  shakeMarble(id: number): void {
    const marble = this.marbleMap[id];
    if (marble) {
      this.scratch.Set(this.randomSource.next() * 10 - 5, this.randomSource.next() * 10 - 5);
      marble.body.ApplyLinearImpulseToCenter(this.scratch, true);
    }
  }

  removeMarble(id: number): void {
    const marble = this.marbleMap[id];
    if (marble) {
      this.world.DestroyBody(marble.body);
      this.releaseMarbleWrappers(marble);
      this.marbleMap[id] = undefined;
    }
  }

  getMarblePosition(id: number, target?: Transform, readAngle = true): Transform | undefined {
    const marble = this.marbleMap[id];
    if (!marble) return undefined;

    const out = target ?? { x: 0, y: 0, angle: 0 };
    out.x = marble.position.x;
    out.y = marble.position.y;
    out.angle = readAngle ? marble.body.GetAngle() : 0;
    return out;
  }

  getEntityRenderStates(): readonly Readonly<MapEntityRenderState>[] {
    // Stage bodies have fixed positions. Only rotating kinematic obstacles
    // need an angle read across the WASM boundary and a fresh snapshot.
    return this.entities.map(({ body, renderState, rotating }) =>
      rotating ? { ...renderState, angle: body.GetAngle() } : renderState
    );
  }

  impact(id: number, positions?: readonly Transform[]): void {
    const src = this.marbleMap[id];
    if (!src) return;

    // Impulses change velocity, not positions, until the next fixed step.
    // Fast-reject distant bodies using this step's samples, then leave the
    // distance and impulse math to Box2D in the original ascending ID order.
    const origin = positions?.[id] ?? src.position;
    const sx = origin.x;
    const sy = origin.y;
    const distVector = this.scratch;
    for (let key = 0; key < this.marbleMap.length; key++) {
      const marble = this.marbleMap[key];
      if (!marble || marble === src) continue;
      const pos = positions?.[key] ?? marble.position;
      const y = pos.y;
      if (Math.abs(y - sy) >= 10) continue;
      const x = pos.x;
      if (Math.abs(x - sx) >= 10) continue;
      distVector.Set(x, y);
      distVector.op_sub(src.position);
      const distSq = distVector.LengthSquared();

      if (distSq < 100) {
        const distance = Math.sqrt(distSq);
        distVector.Normalize();
        const power = 1 - distance / 10;
        distVector.op_mul(power * power * 5);
        marble.body.ApplyLinearImpulseToCenter(distVector, true);
      }
    }
  }

  start(ruleset: SimulationRuleset = CURRENT_SIMULATION_RULESET): void {
    this.ruleset = ruleset;
    for (const marble of this.marbleMap) {
      if (!marble) continue;
      marble.body.SetAwake(true);
      marble.body.SetEnabled(true);
    }
  }

  private isTouchingAny(body: Box2D.b2Body): boolean {
    // New broad-phase contacts are inserted at the front. Overlapping bounds
    // alone do not mean the fixtures touched, especially for a rotating bar.
    for (let edge = body.GetContactList(); this.Box2D.getPointer(edge) !== 0; edge = edge.next) {
      this.borrowed.recordLeak(edge);
      if (this.borrowed.recordLeak(edge.contact).IsTouching()) return true;
      if (this.ruleset === 1) break; // Reproduce the first-contact behavior of older replays.
    }
    return false;
  }

  get hasPreparedStep(): boolean {
    return this.preparedDelta !== undefined;
  }

  private solve(deltaSeconds: number): void {
    this.deleteCandidates.forEach((body) => {
      this.world.DestroyBody(body);
    });
    this.deleteCandidates.length = 0;

    this.world.Step(deltaSeconds, 6, 2);
  }

  prepareStep(deltaSeconds: number): void {
    if (this.hasPreparedStep) return;
    this.solve(deltaSeconds);
    this.preparedDelta = deltaSeconds;
  }

  step(deltaSeconds: number): void {
    if (this.hasPreparedStep) {
      if (this.preparedDelta !== deltaSeconds) throw new Error('Prepared step duration changed');
      this.preparedDelta = undefined;
    } else {
      this.solve(deltaSeconds);
    }

    // Wait for the logical tick before publishing breakable obstacles. If the
    // race was cleared in the interim, its removed marbles no longer touch them.
    for (let i = this.entities.length - 1; i >= 0; i--) {
      const entity = this.entities[i];
      if (entity.destroyOnContact && this.isTouchingAny(entity.body)) {
        this.deleteCandidates.push(entity.body);
        this.entities.splice(i, 1);
      }
    }
  }
}
