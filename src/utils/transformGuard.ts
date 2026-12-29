export function transformGuard(
  ctx: CanvasRenderingContext2D,
  originalTransform: DOMMatrix,
  func: (ctx: CanvasRenderingContext2D) => void
): void {
  try {
    func(ctx);
  } finally {
    ctx.setTransform(originalTransform);
  }
}
