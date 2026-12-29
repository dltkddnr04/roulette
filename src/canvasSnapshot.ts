import type { Rect } from './types/rect.type';

// Limit each opaque backing store to 32 MiB at 4 bytes per pixel. Only one
// of the preview and final result snapshots is live at a time.
const MAX_PIXELS = 8 * 1024 * 1024;

/** Retain already rasterized, opaque pixels. All coordinates are backing pixels. */
export class CanvasSnapshot<Key> {
  private context: CanvasRenderingContext2D | null = null;
  private x = 0;
  private y = 0;
  key: Key | null = null;

  release(): void {
    this.key = null;
    if (this.context) {
      this.context.canvas.width = 0;
      this.context = null;
    }
  }

  capture(
    source: CanvasRenderingContext2D,
    key: Key,
    rect: Rect = { x: 0, y: 0, w: source.canvas.width, h: source.canvas.height }
  ): void {
    const { x, y, w, h } = rect;
    this.key = null;
    if (
      w * h > MAX_PIXELS ||
      w <= 0 ||
      h <= 0 ||
      x < 0 ||
      y < 0 ||
      x + w > source.canvas.width ||
      y + h > source.canvas.height ||
      source.isContextLost?.()
    )
      return;

    if (!this.context) {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) return;
      canvas.addEventListener('contextlost', () => {
        if (this.context === context) this.release();
      });
      this.context = context;
    }
    const { canvas } = this.context;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    if (this.context.isContextLost?.()) return;
    this.context.drawImage(source.canvas, x, y, w, h, 0, 0, w, h);
    this.x = x;
    this.y = y;
    this.key = key;
  }

  draw(target: CanvasRenderingContext2D): boolean {
    if (!this.key || !this.context || this.context.isContextLost?.()) return false;
    target.save();
    target.resetTransform();
    target.drawImage(this.context.canvas, this.x, this.y);
    target.restore();
    return true;
  }
}
