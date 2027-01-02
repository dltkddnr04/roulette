import type { Camera } from './camera';
import { CanvasSnapshot } from './canvasSnapshot';
import { canvasHeight, canvasWidth, initialZoom, Themes, winnerAreaHeight } from './data/constants';
import type { StageDef } from './data/maps';
import { getLocaleRevision, translate } from './localization';
import { MarblePhotos } from './marblePhotos';
import { type MarbleColors, type MarbleRenderOptions, renderMarble } from './marbleRenderer';
import { MINIMAP_INSET, MINIMAP_WIDTH } from './minimap';
import { isRenderScale, type RenderScale, type WinnerRange } from './options';
import type { PresentationEffectsRenderState } from './presentationEffects';
import type { SkillEffectRenderState } from './skillEffect';
import type { ColorTheme } from './types/ColorTheme';
import type { EntityShape, MapEntityRenderState } from './types/MapEntity.type';
import type { MarblePresentationState, MarbleRenderState } from './types/MarbleRenderState.type';
import type { Rect } from './types/rect.type';
import type { VectorLike } from './types/VectorLike';
import type { UIObject } from './UIObject';

export type RenderParameters = {
  /** Synthetic preview marbles keep the same array identity until the next edit. */
  preview?: boolean;
  camera: Camera;
  stage: StageDef;
  sponsorImage: HTMLImageElement | null;
  entities: MapEntityRenderState[];
  marbles: MarbleRenderState[];
  winners: readonly MarblePresentationState[];
  effects: PresentationEffectsRenderState;
  winnerRange: WinnerRange;
  /** 진행 중에는 null, 당첨자가 모두 확정되면 당첨자 배열 */
  result: readonly MarblePresentationState[] | null;
  size: VectorLike;
  theme: ColorTheme;
  alpha: number;
  skillsEnabled: boolean;
};

const WINNER_TEXT_OFFSET = 30;
const RESULT_PANEL_MAX_WIDTH_RATIO = 0.9;
const RESULT_PANEL_MAX_HEIGHT_RATIO = 0.8;
const RESULT_COLUMN_MAX_WIDTH = 280;
const PROGRESS_MAX_WIDTH_RATIO = 0.3;
const PROGRESS_ACCENT = 'rgba(255, 215, 0, 0.8)';
const CLOSE_HIT_PADDING = 8;
const DEFAULT_SPONSOR_BOARD_WIDTH = 4;
const DEFAULT_SPONSOR_BOARD_HEIGHT = 1;

function inRect(rect: Rect | undefined, x: number, y: number): boolean {
  return !!rect && x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
}

function resultCloseButtonSize(height: number): number {
  return Math.min(34, Math.max(20, height * 0.045));
}

function drawResultCloseCircle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  fill: string
): Rect {
  const arm = size * 0.22;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.lineWidth = Math.max(1.5, size * 0.07);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - arm, cy - arm);
  ctx.lineTo(cx + arm, cy + arm);
  ctx.moveTo(cx + arm, cy - arm);
  ctx.lineTo(cx - arm, cy + arm);
  ctx.stroke();
  ctx.restore();

  return {
    x: cx - size / 2 - CLOSE_HIT_PADDING,
    y: cy - size / 2 - CLOSE_HIT_PADDING,
    w: size + CLOSE_HIT_PADDING * 2,
    h: size + CLOSE_HIT_PADDING * 2,
  };
}

// Stage geometry is immutable. A circle around the local origin covers every
// box rotation, while long static polylines benefit from tighter bounds.
const shapeBounds = new WeakMap<EntityShape, Rect>();

function getShapeBounds(shape: EntityShape): Rect {
  const cached = shapeBounds.get(shape);
  if (cached) return cached;
  let bounds: Rect;
  if (shape.type === 'polyline') {
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    for (const [x, y] of shape.points) {
      left = Math.min(x, left);
      right = Math.max(x, right);
      top = Math.min(y, top);
      bottom = Math.max(y, bottom);
    }
    bounds = { x: left, y: top, w: right - left, h: bottom - top };
  } else {
    const r = shape.type === 'circle' ? shape.radius : Math.hypot(shape.halfWidth, shape.halfHeight);
    bounds = { x: -r, y: -r, w: 2 * r, h: 2 * r };
  }
  shapeBounds.set(shape, bounds);
  return bounds;
}

// Long winding walls can have bounds spanning the entire track. Reject only
// if every segment lies outside the padded viewport. Any potentially visible
// stroke keeps its full original path, joins and shadow surface.
function wallInView(points: [number, number][], x: number, y: number, w: number, h: number): boolean {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if ((a[1] < y - h && b[1] < y - h) || (a[1] > y + h && b[1] > y + h)) continue;
    if ((a[0] < x - w && b[0] < x - w) || (a[0] > x + w && b[0] > x + w)) continue;
    return true;
  }
  return false;
}

const kkwak = new URL('../assets/images/kkwak.png', import.meta.url);
const marbleSkins = new Map<string, URL>([
  ['챔루', new URL('../assets/images/chamru.png', import.meta.url)],
  ['쿠빈', new URL('../assets/images/kubin.png', import.meta.url)],
  ['꽉변', kkwak],
  ['꽉변호사', kkwak],
  ['꽉 변호사', kkwak],
  ['주누피', new URL('../assets/images/junyoop.png', import.meta.url)],
  ['왈도쿤', new URL('../assets/images/waldokun.png', import.meta.url)],
]);

type PreviewFrame = {
  marbles: MarbleRenderState[];
  stage: StageDef;
  entityCount: number;
  locale: number;
  theme: ColorTheme;
  skills: boolean;
  first: number;
  last: number;
  x: number;
  y: number;
  zoom: number;
};

type WinnerGrid = { theme: ColorTheme; first: number; locale: number };

export class RouletteRenderer {
  protected _canvas!: HTMLCanvasElement;
  protected ctx!: CanvasRenderingContext2D;
  private _logicalWidth = canvasWidth;
  private _logicalHeight = canvasHeight;
  private _renderScale: RenderScale = 0.5;
  private _logicalToPhysicalScale = 1;
  private _fullHeightPainted = false;
  private _dprMediaQueryList: MediaQueryList | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _disposed = false;
  private readonly _contextLost = () => this.releaseSnapshots();
  private readonly _pendingImages = new Set<HTMLImageElement>();
  private _resizeHandler = () => {
    this.resize();
    this.watchDevicePixelRatio();
  };
  public sizeFactor = 1;

  private readonly _preview = new CanvasSnapshot<PreviewFrame>();
  readonly photos = new MarblePhotos(() => {
    this._preview.key = null;
  });
  private readonly _winnerGrid = new CanvasSnapshot<WinnerGrid>();
  private _lastViewX = NaN;
  private _lastViewY = NaN;
  private _lastZoom = NaN;
  private readonly _marbleColors: MarbleColors[] = [];
  private readonly _images = new Map<URL, HTMLImageElement | null>();
  protected _theme: ColorTheme = Themes.dark;
  private _resultCloseRect: Rect | null = null;
  private _resultPopupClosed = false;
  private _lastResult: readonly MarblePresentationState[] | null = null;

  get width() {
    return this._logicalWidth;
  }

  get height() {
    return this._logicalHeight;
  }

  get canvas() {
    return this._canvas;
  }

  set theme(value: ColorTheme) {
    this._theme = value;
  }

  public setRenderScale(value: RenderScale): void {
    if (!isRenderScale(value)) return;

    this._renderScale = value;
    this.resize();
  }

  public resize(entries?: ResizeObserverEntry[]): void {
    if (this._disposed || !this._canvas) return;

    const realSize = entries?.[0]?.contentRect ?? this._canvas.getBoundingClientRect();
    if (realSize.width <= 0 || realSize.height <= 0) return;

    // Keep the logical viewport's minimum for framing, but derive the physical
    // backing resolution solely from the display size and selected quality.
    const logicalWidth = Math.max(realSize.width / 2, 640);
    const logicalHeight = (logicalWidth / realSize.width) * realSize.height;
    const devicePixelRatio =
      typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const physicalWidth = Math.max(1, Math.round(realSize.width * devicePixelRatio * this._renderScale));
    // Test coverage in CSS pixels before converting through logical units.
    // Going through the two scales can turn an exact 844 into 843.9999999999999.
    const paintedHeight = (physicalWidth / realSize.width) * realSize.height;
    const physicalHeight = Math.max(1, Math.round(paintedHeight));
    this._fullHeightPainted = paintedHeight >= physicalHeight;

    if (
      logicalWidth !== this.width ||
      logicalHeight !== this.height ||
      physicalWidth !== this._canvas.width ||
      physicalHeight !== this._canvas.height
    ) {
      this.releaseSnapshots();
    }
    this._logicalWidth = logicalWidth;
    this._logicalHeight = logicalHeight;
    this._logicalToPhysicalScale = physicalWidth / logicalWidth;
    this.sizeFactor = logicalWidth / realSize.width;

    if (this._canvas.width !== physicalWidth) this._canvas.width = physicalWidth;
    if (this._canvas.height !== physicalHeight) this._canvas.height = physicalHeight;
  }

  private watchDevicePixelRatio(): void {
    if (this._dprMediaQueryList) {
      if (typeof this._dprMediaQueryList.removeEventListener === 'function') {
        this._dprMediaQueryList.removeEventListener('change', this._resizeHandler);
      }
      if (typeof this._dprMediaQueryList.removeListener === 'function') {
        this._dprMediaQueryList.removeListener(this._resizeHandler);
      }
    }
    this._dprMediaQueryList = null;

    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const devicePixelRatio =
      Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    this._dprMediaQueryList = window.matchMedia(`(resolution: ${devicePixelRatio}dppx)`);

    if (typeof this._dprMediaQueryList.addEventListener === 'function') {
      this._dprMediaQueryList.addEventListener('change', this._resizeHandler);
    } else if (typeof this._dprMediaQueryList.addListener === 'function') {
      this._dprMediaQueryList.addListener(this._resizeHandler);
    }
  }

  async init() {
    if (this._disposed) return;
    this._canvas = document.createElement('canvas');
    const context = this._canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas rendering is unavailable');
    this.ctx = context;
    this._canvas.addEventListener('contextlost', this._contextLost);
    document.body.appendChild(this._canvas);

    this._resizeObserver = new ResizeObserver((entries) => this.resize(entries));
    this._resizeObserver.observe(this._canvas);
    window.addEventListener('resize', this._resizeHandler);
    this.watchDevicePixelRatio();
    this.resize();
  }

  /** Release listeners and backing stores owned by this renderer. */
  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    if (typeof window !== 'undefined') window.removeEventListener('resize', this._resizeHandler);
    if (this._dprMediaQueryList) {
      if (typeof this._dprMediaQueryList.removeEventListener === 'function') {
        this._dprMediaQueryList.removeEventListener('change', this._resizeHandler);
      } else if (typeof this._dprMediaQueryList.removeListener === 'function') {
        this._dprMediaQueryList.removeListener(this._resizeHandler);
      }
      this._dprMediaQueryList = null;
    }
    if (this._canvas) {
      this._canvas.removeEventListener('contextlost', this._contextLost);
      this._canvas.remove();
    }
    for (const image of this._pendingImages) image.onload = image.onerror = null;
    this._pendingImages.clear();
    this._images.clear();
    this.photos.dispose();
    this.releaseSnapshots();
  }

  private getMarbleImage(name: string): CanvasImageSource | undefined {
    const photo = this.photos.find(name);
    if (photo) return photo;
    const url = marbleSkins.get(name);
    if (!url) return undefined;
    const cached = this._images.get(url);
    if (cached !== undefined) return cached ?? undefined;

    // Pending and failed requests both use the ordinary marble on subsequent frames.
    this._images.set(url, null);
    const image = new Image();
    this._pendingImages.add(image);
    image.onload = () => {
      this._pendingImages.delete(image);
      this._images.set(url, image);
      this._preview.key = null;
    };
    image.onerror = () => {
      this._pendingImages.delete(image);
      console.warn('Marble skin unavailable', name);
    };
    image.src = url.href;
    return undefined;
  }

  protected onBeforeEntities(): void {}
  protected onAfterScene(): void {}

  private releaseSnapshots(): void {
    this._preview.release();
    this._winnerGrid.release();
  }

  private canReusePixels(): boolean {
    // Custom render hooks and non-opaque compositing can depend on what the
    // previous frame left behind, even when all scene inputs match.
    return (
      this.constructor === RouletteRenderer &&
      (this._theme === Themes.dark || this._theme === Themes.light) &&
      this.ctx.globalAlpha === 1 &&
      this.ctx.globalCompositeOperation === 'source-over' &&
      !this.ctx.shadowBlur &&
      (!this.ctx.filter || this.ctx.filter === 'none')
    );
  }

  private matchesPreview(params: RenderParameters): boolean {
    const frame = this._preview.key;
    const { camera, winnerRange } = params;
    return (
      !!frame &&
      frame.marbles === params.marbles &&
      frame.theme === params.theme &&
      frame.locale === getLocaleRevision() &&
      frame.stage === params.stage &&
      frame.entityCount === params.entities.length &&
      frame.skills === params.skillsEnabled &&
      frame.first === winnerRange.start &&
      frame.last === winnerRange.end &&
      frame.x === camera.x &&
      frame.y === camera.y &&
      frame.zoom === camera.zoom
    );
  }

  private savePreview(params: RenderParameters): void {
    this._preview.capture(this.ctx, {
      marbles: params.marbles,
      theme: params.theme,
      stage: params.stage,
      entityCount: params.entities.length,
      locale: getLocaleRevision(),
      first: params.winnerRange.start,
      last: params.winnerRange.end,
      skills: params.skillsEnabled,
      x: params.camera.x,
      y: params.camera.y,
      zoom: params.camera.zoom,
    });
  }

  render(renderParameters: RenderParameters, uiObjects: UIObject[]) {
    this._theme = renderParameters.theme;
    const logicalWidth = this.width;
    const logicalHeight = this.height;

    // Never reuse the scene while the race is live, a sponsor may animate,
    // or custom hooks can paint new content. The minimap and HUD stay live.
    const { camera } = renderParameters;
    const preview =
      renderParameters.preview &&
      this.canReusePixels() &&
      !renderParameters.sponsorImage &&
      !renderParameters.effects.skillEffects.length &&
      !renderParameters.winners.length &&
      // If the last scanline is only partly painted, its color depends on the
      // previous frame. Replaying a snapshot would change edge antialiasing.
      this._fullHeightPainted;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (preview && this.matchesPreview(renderParameters) && this._preview.draw(this.ctx)) {
      this.ctx.scale(this._logicalToPhysicalScale, this._logicalToPhysicalScale);
    } else {
      if (!preview) this._preview.release();
      const stable = this.renderScene(renderParameters);
      // Avoid a full canvas copy on each frame while the user pans.
      if (
        preview &&
        stable &&
        camera.x === this._lastViewX &&
        camera.y === this._lastViewY &&
        camera.zoom === this._lastZoom
      ) {
        this.savePreview(renderParameters);
      }
    }
    this._lastViewX = camera.x;
    this._lastViewY = camera.y;
    this._lastZoom = camera.zoom;
    this.onAfterScene();

    uiObjects.forEach((obj) => obj.render(this.ctx, renderParameters, logicalWidth, logicalHeight));
    this.renderParticles(renderParameters.effects);
    this.renderWinnerProgress(renderParameters);
    this.renderResult(renderParameters);
  }

  private renderScene(renderParameters: RenderParameters): boolean {
    const logicalWidth = this.width;
    const logicalHeight = this.height;
    this.ctx.scale(this._logicalToPhysicalScale, this._logicalToPhysicalScale);
    this.ctx.fillStyle = this._theme.background;
    this.ctx.fillRect(0, 0, logicalWidth, logicalHeight);
    let stable = false;
    this.ctx.save();
    this.ctx.scale(initialZoom, initialZoom);
    this.ctx.textAlign = 'left';
    this.ctx.textBaseline = 'top';
    this.ctx.font = '0.4pt sans-serif';
    this.ctx.lineWidth = 3 / (renderParameters.camera.zoom + initialZoom);
    renderParameters.camera.renderScene(
      this.ctx,
      () => {
        this.renderSponsorBoards(renderParameters.stage, renderParameters.sponsorImage);
        this.onBeforeEntities();
        stable = this.renderEntities(renderParameters);
        this.renderEffects(renderParameters);
        this.renderMarbles(renderParameters);
      },
      { x: logicalWidth, y: logicalHeight }
    );
    this.ctx.restore();
    return stable;
  }

  private renderSponsorBoards(stage: StageDef, image: HTMLImageElement | null): void {
    if (!image || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
    if (!stage.branding?.length) return;

    const imageRatio = image.naturalWidth / image.naturalHeight;
    this.ctx.save();
    stage.branding.forEach((board) => {
      const width = board.w ?? DEFAULT_SPONSOR_BOARD_WIDTH;
      const height = board.h ?? DEFAULT_SPONSOR_BOARD_HEIGHT;
      if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return;

      const left = board.x - width / 2;
      const top = board.y - height / 2;
      this.ctx.fillStyle = '#fff';
      this.ctx.fillRect(left, top, width, height);

      const boardRatio = width / height;
      const drawWidth = imageRatio > boardRatio ? width : height * imageRatio;
      const drawHeight = imageRatio > boardRatio ? width / imageRatio : height;
      this.ctx.drawImage(image, left + (width - drawWidth) / 2, top + (height - drawHeight) / 2, drawWidth, drawHeight);
    });
    this.ctx.restore();
  }

  private renderEntities({ entities, camera, size, stage, preview }: RenderParameters): boolean {
    let stable = true;
    const zoom = camera.zoom * initialZoom;
    const halfWidth = size.x / (2 * zoom);
    const halfHeight = size.y / (2 * zoom);
    const pixelSize = 1 / (zoom * this._logicalToPhysicalScale);
    for (const entity of entities) {
      const shape = entity.shape;
      const style = this._theme.entity[shape.type];
      // Canvas shadowBlur does not follow the current transform.
      const bloomRadius = style.bloomRadius * this._logicalToPhysicalScale;
      // The simulation keeps all stage centers fixed. A box's bounding circle
      // covers every rotation. A rotating polyline can enter the view later.
      const rotating = preview && stage.entities?.[entity.id]?.props.angularVelocity;
      if (rotating && shape.type === 'polyline') stable = false;
      if (shape.type !== 'polyline' || entity.angle === 0) {
        const bounds = getShapeBounds(shape);
        // Shadows are measured in backing pixels, strokes in world units.
        const margin = (3 * bloomRadius + 2) * pixelSize + 5 * this.ctx.lineWidth;
        const x = entity.x + bounds.x - camera.x;
        const y = entity.y + bounds.y - camera.y;
        if (
          x > halfWidth + margin ||
          x + bounds.w < -halfWidth - margin ||
          y > halfHeight + margin ||
          y + bounds.h < -halfHeight - margin
        )
          continue;
        if (
          shape.type === 'polyline' &&
          !wallInView(shape.points, camera.x - entity.x, camera.y - entity.y, halfWidth + margin, halfHeight + margin)
        )
          continue;
      }
      if (rotating) stable = false;
      this.ctx.save();
      try {
        this.ctx.translate(entity.x, entity.y);
        this.ctx.rotate(entity.angle);
        this.ctx.fillStyle = shape.color ?? style.fill;
        this.ctx.strokeStyle = shape.color ?? style.outline;
        this.ctx.shadowBlur = bloomRadius;
        this.ctx.shadowColor = shape.bloomColor ?? shape.color ?? style.bloom;
        switch (shape.type) {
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
          case 'box': {
            const w = shape.halfWidth * 2;
            const h = shape.halfHeight * 2;
            this.ctx.rotate(shape.rotation);
            this.ctx.fillRect(-w / 2, -h / 2, w, h);
            this.ctx.strokeRect(-w / 2, -h / 2, w, h);
            break;
          }
          case 'circle':
            this.ctx.beginPath();
            this.ctx.arc(0, 0, shape.radius, 0, Math.PI * 2, false);
            this.ctx.stroke();
            break;
        }
      } finally {
        this.ctx.restore();
      }
    }
    return stable;
  }

  private renderEffects({ effects, camera }: RenderParameters) {
    effects.skillEffects.forEach((effect) => {
      this.renderSkillEffect(effect, camera.zoom * initialZoom);
    });
  }

  private renderSkillEffect(effect: SkillEffectRenderState, zoom: number) {
    this.ctx.save();
    this.ctx.globalAlpha = effect.alpha;
    this.ctx.strokeStyle = this._theme.skillColor;
    this.ctx.lineWidth = 1 / zoom;
    this.ctx.beginPath();
    this.ctx.arc(effect.x, effect.y, effect.size, 0, Math.PI * 2);
    this.ctx.stroke();
    this.ctx.restore();
  }

  private renderParticles({ particles }: PresentationEffectsRenderState) {
    if (!particles.length) return;
    const { ctx } = this;
    const width = this._canvas.width / this._logicalToPhysicalScale;
    const height = this._canvas.height / this._logicalToPhysicalScale;
    const padding = 1 / this._logicalToPhysicalScale;
    ctx.save();
    let alpha = -1;
    for (const particle of particles) {
      const x = particle.x;
      const y = particle.y;
      if (x + 20 < -padding || y + 20 < -padding || x > width + padding || y > height + padding) continue;
      if (alpha !== particle.alpha) {
        alpha = particle.alpha;
        ctx.globalAlpha = alpha;
      }
      ctx.fillStyle = particle.color;
      ctx.fillRect(x, y, 20, 20);
    }
    ctx.restore();
  }

  private renderMarbles({ marbles, camera, winnerRange, winners, size, skillsEnabled }: RenderParameters) {
    const firstIndex = winnerRange.start - winners.length;
    const lastIndex = winnerRange.end - winners.length;

    const zoom = camera.zoom * initialZoom;
    const halfWidth = size.x / zoom / 2;
    const halfHeight = size.y / zoom / 2;
    const left = camera.x - halfWidth;
    const right = camera.x + halfWidth;
    const top = camera.y - halfHeight;
    const bottom = camera.y + halfHeight;
    const options: MarbleRenderOptions = {
      colors: this._marbleColors,
      zoom,
      transform: this.ctx.getTransform(),
      outline: false,
      skin: undefined,
      theme: this._theme,
      skillsEnabled,
    };
    this.ctx.font = '12pt sans-serif';
    this.ctx.shadowBlur = 0;
    for (let i = 0; i < marbles.length; i++) {
      const marble = marbles[i];
      const { x, y } = marble.position;
      const radius = marble.size / 2;
      // Start loading every named skin on its first frame even if it is off screen.
      const skin = this.getMarbleImage(marble.name);
      if (x + radius < left || x - radius > right || y + radius < top || y - radius > bottom) continue;
      options.outline = i >= firstIndex && i <= lastIndex;
      options.skin = skin;
      renderMarble(this.ctx, marble, options);
    }
  }

  private renderResult(params: RenderParameters) {
    const result = params.result;
    // 새 결과가 나오면(또는 리셋되면) 닫힘 상태를 푼다. _result는 확정될 때마다 새 배열이다
    if (result !== this._lastResult) {
      this._winnerGrid.release();
      this._lastResult = result;
      this._resultPopupClosed = false;
    }
    this._resultCloseRect = null;
    if (!result) return;
    // 1명이면 기존 하단 Winner 표시, 여러명이면 화면 중앙 당첨자 목록 팝업
    if (result.length === 1) {
      this.renderWinner(result[0], params.theme);
    } else if (!this._resultPopupClosed) {
      this.renderWinnerList(result, params);
    }
  }

  /** 결과 팝업 닫기 버튼을 눌렀는지 */
  getResultCloseHitAt(x: number, y: number): boolean {
    return inRect(this._resultCloseRect ?? undefined, x, y);
  }

  closeResultPopup(): void {
    this._winnerGrid.release();
    this._resultPopupClosed = true;
  }

  /**
   * 여러명 모드에서 확정된 당첨자를 좌측 상단에 상시 표시한다.
   * 우측은 랭킹 리스트가 구슬 수만큼 내려오므로 겹친다. 좌측은 미니맵이 세로로 긴
   * 스트립이라 그 오른쪽에 붙인다.
   */
  private renderWinnerProgress({ winners, winnerRange, result, theme }: RenderParameters) {
    const { start, end } = winnerRange;
    if (end <= start) return; // 1명 추첨은 기존 하단 Winner 표시를 쓴다

    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    const lineHeight = Math.min(24, Math.max(14, h * 0.042));
    const pad = lineHeight * 0.6;
    const rankWidth = lineHeight * 1.9;
    const headerFont = `bold ${lineHeight * 0.7}px sans-serif`;
    const rankFont = `${lineHeight * 0.6}px sans-serif`;
    const nameFont = `bold ${lineHeight * 0.72}px sans-serif`;

    // 확정 전에는 골인한 당첨자만, 확정 후에는 최종 명단(조기 확정분 포함)을 쓴다
    const source = result ?? winners;
    const begin = result ? 0 : Math.min(start, winners.length);
    const limit = result ? result.length : Math.min(end + 1, winners.length);
    const count = limit - begin;
    const header = translate('winnerProgress', { confirmed: count, total: end - start + 1 });

    // Only visit the rows that fit, even when thousands of winners are confirmed.
    const maxRows = Math.max(1, Math.floor((h * 0.55) / lineHeight) - 2);
    const hidden = Math.max(0, count - maxRows);
    const firstShown = begin + hidden;
    const foldLabel = hidden ? translate('moreWinners', { count: hidden }) : '';

    ctx.save();

    ctx.font = headerFont;
    let contentW = ctx.measureText(header).width;
    ctx.font = nameFont;
    for (let i = firstShown; i < limit; i++) {
      const marble = source[i];
      contentW = Math.max(contentW, rankWidth + ctx.measureText(marble.name).width);
    }
    if (hidden > 0) {
      ctx.font = rankFont;
      contentW = Math.max(contentW, ctx.measureText(foldLabel).width);
    }

    const panelW = Math.min(contentW + pad * 2, w * PROGRESS_MAX_WIDTH_RATIO);
    const rows = count - hidden + (hidden > 0 ? 1 : 0);
    // 헤더와 목록 사이 간격은 목록이 있을 때만 준다. 항상 주면 당첨자가 없을 때
    // 아래쪽에만 빈 공간이 남아 위아래 여백이 어긋난다
    const headerGap = rows > 0 ? lineHeight * 0.35 : 0;
    const panelH = pad * 2 + lineHeight + headerGap + rows * lineHeight;
    const panelX = MINIMAP_INSET + MINIMAP_WIDTH + pad;
    const panelY = MINIMAP_INSET; // 미니맵 상단과 맞춘다

    ctx.fillStyle = theme.winnerBackground;
    ctx.fillRect(panelX, panelY, panelW, panelH);
    ctx.strokeStyle = PROGRESS_ACCENT;
    ctx.lineWidth = 2;
    ctx.strokeRect(panelX, panelY, panelW, panelH);

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = headerFont;
    ctx.fillStyle = theme.winnerText;
    ctx.fillText(header, panelX + pad, panelY + pad + lineHeight / 2);

    let y = panelY + pad + lineHeight + headerGap + lineHeight / 2;
    if (hidden > 0) {
      ctx.font = rankFont;
      ctx.fillStyle = theme.winnerText;
      ctx.fillText(foldLabel, panelX + pad, y);
      y += lineHeight;
    }

    for (let i = firstShown; i < limit; i++) {
      const marble = source[i];
      ctx.save();
      ctx.beginPath();
      ctx.rect(panelX, y - lineHeight / 2, panelW, lineHeight);
      ctx.clip();

      ctx.font = rankFont;
      ctx.fillStyle = theme.winnerText;
      ctx.fillText(`#${start + i - begin + 1}`, panelX + pad, y);

      ctx.font = nameFont;
      ctx.fillStyle = `hsl(${marble.hue} 100% ${theme.marbleLightness}%)`;
      ctx.fillText(marble.name, panelX + pad + rankWidth, y);
      ctx.restore();
      y += lineHeight;
    }

    ctx.restore();
  }

  /** 당첨자가 여러명일 때 화면 중앙에 목록 팝업을 그린다 */
  private renderWinnerList(winners: readonly MarblePresentationState[], { theme, winnerRange }: RenderParameters) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    const lineHeight = Math.min(32, Math.max(16, h * 0.05));
    const padding = lineHeight;
    const titleHeight = lineHeight * 2;

    // 세로로 다 안 들어가면 열을 늘린다
    const maxRows = Math.max(
      1,
      Math.floor((h * RESULT_PANEL_MAX_HEIGHT_RATIO - titleHeight - padding * 2) / lineHeight)
    );
    const cols = Math.max(1, Math.ceil(winners.length / maxRows));
    const rows = Math.ceil(winners.length / cols);

    const colWidth = Math.min(RESULT_COLUMN_MAX_WIDTH, (w * RESULT_PANEL_MAX_WIDTH_RATIO - padding * 2) / cols);
    const panelW = colWidth * cols + padding * 2;
    const panelH = titleHeight + rows * lineHeight + padding;
    const panelX = (w - panelW) / 2;
    const panelY = (h - panelH) / 2;

    ctx.save();

    ctx.fillStyle = theme.winnerBackground;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = theme.background;
    ctx.fillRect(panelX, panelY, panelW, panelH);
    ctx.strokeStyle = theme.winnerText;
    ctx.lineWidth = 2;
    ctx.strokeRect(panelX, panelY, panelW, panelH);

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = theme.winnerText;
    ctx.font = `bold ${lineHeight * 1.1}px sans-serif`;
    ctx.fillText(translate('winnerCount', { count: winners.length }), w / 2, panelY + titleHeight / 2);

    // 버튼 중심을 팝업 우상단 꼭지점에 맞춰 걸쳐놓는다. 뒤가 비치지 않게 불투명하게 채우되,
    // 검정으로 채우면 다크 테마에서 배경과 같아져 버튼으로 안 보이므로 대비되는 색을 쓴다
    this._resultCloseRect = drawResultCloseCircle(ctx, panelX + panelW, panelY, resultCloseButtonSize(h), '#222');

    // The result is frozen once per round. Only cache the opaque list inside
    // the panel. The dimmed race, title, close control and hit area stay live.
    const scale = this._logicalToPhysicalScale;
    const canReuseGrid = winners.length >= 16 && padding * scale >= 5 && this.canReusePixels();
    const grid = canReuseGrid && this._winnerGrid.key;
    const locale = getLocaleRevision();
    if (
      grid &&
      grid.theme === theme &&
      grid.first === winnerRange.start &&
      grid.locale === locale &&
      this._winnerGrid.draw(ctx)
    ) {
      ctx.restore();
      return;
    }

    const rankWidth = lineHeight * 1.8;
    winners.forEach((marble, i) => {
      const col = Math.floor(i / rows);
      const row = i % rows;
      const x = panelX + padding + col * colWidth;
      const y = panelY + titleHeight + row * lineHeight + lineHeight / 2;

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y - lineHeight / 2, colWidth, lineHeight);
      ctx.clip();

      ctx.textAlign = 'right';
      ctx.fillStyle = theme.winnerText;
      ctx.font = `${lineHeight * 0.6}px sans-serif`;
      ctx.fillText(`#${winnerRange.start + i + 1}`, x + rankWidth * 0.8, y);

      ctx.textAlign = 'left';
      ctx.fillStyle = `hsl(${marble.hue} 100% ${theme.marbleLightness}%)`;
      ctx.font = `bold ${lineHeight * 0.75}px sans-serif`;
      ctx.fillText(marble.name, x + rankWidth, y);
      ctx.restore();
    });

    if (canReuseGrid) {
      // Expand to whole pixels, including the antialiased clip edges, while
      // remaining clear of the panel's translucent border.
      const x = Math.floor((panelX + padding) * scale) - 1;
      const y = Math.floor((panelY + titleHeight) * scale) - 1;
      const right = Math.ceil((panelX + padding + colWidth * cols) * scale) + 1;
      const bottom = Math.ceil((panelY + titleHeight + rows * lineHeight) * scale) + 1;
      this._winnerGrid.capture(ctx, { theme, first: winnerRange.start, locale }, { x, y, w: right - x, h: bottom - y });
    }
    ctx.restore();
  }

  private renderWinner(winner: MarblePresentationState, theme: ColorTheme) {
    const w = this.width;
    const h = this.height;

    this.ctx.save();
    this.ctx.fillStyle = theme.winnerBackground;
    this.ctx.fillRect(w / 2, h - winnerAreaHeight, w / 2, winnerAreaHeight);

    // Draw marble image or colored circle
    const marbleSize = 100;
    const marbleCenterX = w - marbleSize / 2 - 20;
    const marbleCenterY = h - winnerAreaHeight / 2;
    const original = this.photos.forWinner(winner.name);
    const marbleImage = original ?? this.getMarbleImage(winner.name);

    if (marbleImage) {
      this.ctx.save();
      this.ctx.beginPath();
      this.ctx.arc(marbleCenterX, marbleCenterY, marbleSize / 2, 0, Math.PI * 2);
      this.ctx.clip();
      this.ctx.drawImage(
        marbleImage,
        marbleCenterX - marbleSize / 2,
        marbleCenterY - marbleSize / 2,
        marbleSize,
        marbleSize
      );
      this.ctx.restore();
    } else {
      this.ctx.beginPath();
      this.ctx.arc(marbleCenterX, marbleCenterY, marbleSize / 2, 0, Math.PI * 2);
      this.ctx.fillStyle = `hsl(${winner.hue} 100% ${theme.marbleLightness}%)`;
      this.ctx.fill();
    }

    this.ctx.fillStyle = theme.winnerText;
    this.ctx.strokeStyle = theme.winnerOutline;

    this.ctx.font = 'bold 48px sans-serif';
    this.ctx.textAlign = 'right';
    this.ctx.lineWidth = 4;
    const textRightX = marbleCenterX - marbleSize / 2 - 20;
    if (theme.winnerOutline) {
      this.ctx.strokeText(translate('Winner'), textRightX, h - 120 + WINNER_TEXT_OFFSET);
    }

    this.ctx.fillText(translate('Winner'), textRightX, h - 120 + WINNER_TEXT_OFFSET);
    this.ctx.font = 'bold 72px sans-serif';
    this.ctx.fillStyle = `hsl(${winner.hue} 100% ${theme.marbleLightness}%)`;
    if (theme.winnerOutline) {
      this.ctx.strokeText(winner.name, textRightX, h - 55 + WINNER_TEXT_OFFSET);
    }
    this.ctx.fillText(winner.name, textRightX, h - 55 + WINNER_TEXT_OFFSET);
    this.ctx.restore();
  }
}
