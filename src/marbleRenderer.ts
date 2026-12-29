import type { ColorTheme } from './types/ColorTheme';
import type { MarbleRenderState } from './types/MarbleRenderState.type';
import type { Transform } from './utils/interpolation';
import { transformGuard } from './utils/transformGuard';
import { rad } from './utils/utils';

export type MarbleColors = { hue: number; lightness: number; body: string; name: string };

export type MarbleRenderOptions = {
  colors: MarbleColors[];
  zoom: number;
  transform: DOMMatrix;
  outline: boolean;
  skin?: CanvasImageSource;
  theme: ColorTheme;
  skillsEnabled: boolean;
};

// IDs are dense and capped by the roster limit. Keep one pair of CSS
// strings per visible id instead of converting fractional hues every frame.
function getColors(state: MarbleRenderState, options: MarbleRenderOptions): MarbleColors {
  const { id, hue } = state;
  const lightness = options.theme.marbleLightness + 25 * Math.min(1, state.impact / 500);
  let entry = options.colors[id];
  if (!entry || entry.hue !== hue || entry.lightness !== lightness) {
    entry = { hue, lightness, body: `hsl(${hue} 100% ${lightness}%)`, name: `hsl(${hue} 100% 70%)` };
    options.colors[id] = entry;
  }
  return entry;
}

function drawMarbleBody(ctx: CanvasRenderingContext2D, state: MarbleRenderState, position: Transform) {
  ctx.beginPath();
  ctx.arc(position.x, position.y, state.size / 2, 0, Math.PI * 2);
  ctx.fill();
}

function drawName(
  ctx: CanvasRenderingContext2D,
  state: MarbleRenderState,
  zoom: number,
  position: Transform,
  transform: DOMMatrix,
  color: string
) {
  transformGuard(ctx, transform, () => {
    ctx.strokeStyle = 'black';
    ctx.lineWidth = 2;
    ctx.fillStyle = color;
    ctx.translate(position.x, position.y + 0.25);
    ctx.scale(1 / zoom, 1 / zoom);
    ctx.strokeText(state.name, 0, 0);
    ctx.fillText(state.name, 0, 0);
  });
}

function drawOutline(ctx: CanvasRenderingContext2D, state: MarbleRenderState, lineWidth: number, position: Transform) {
  ctx.beginPath();
  ctx.lineWidth = lineWidth;
  ctx.arc(position.x, position.y, state.size / 2, 0, Math.PI * 2);
  ctx.stroke();
}

function renderCoolTime(
  ctx: CanvasRenderingContext2D,
  state: MarbleRenderState,
  zoom: number,
  theme: ColorTheme,
  position: Transform
) {
  ctx.strokeStyle = theme.coolTimeIndicator;
  ctx.lineWidth = 1 / zoom;
  ctx.beginPath();
  ctx.arc(
    position.x,
    position.y,
    state.size / 2 + 2 / zoom,
    rad(270),
    rad(270 + (360 * state.coolTime) / state.maxCoolTime)
  );
  ctx.stroke();
}

export function renderMarble(
  ctx: CanvasRenderingContext2D,
  state: MarbleRenderState,
  options: MarbleRenderOptions
): void {
  const { zoom, outline, skin, theme, skillsEnabled, transform } = options;
  const position = state.position;
  const halfSize = state.size / 2;
  const colors = getColors(state, options);
  if (skin) {
    transformGuard(ctx, transform, () => {
      ctx.translate(position.x, position.y);
      ctx.rotate(position.angle);
      ctx.drawImage(skin, -halfSize, -halfSize, state.size, state.size);
    });
  } else {
    ctx.fillStyle = colors.body;
    drawMarbleBody(ctx, state, position);
  }

  drawName(ctx, state, zoom, position, transform, colors.name);

  if (outline) {
    ctx.strokeStyle = theme.marbleWinningBorder;
    drawOutline(ctx, state, 2 / zoom, position);
  }

  if (skillsEnabled) {
    renderCoolTime(ctx, state, zoom, theme, position);
  }
}
