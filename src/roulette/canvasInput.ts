import type { MouseEventName } from '../types/mouseEvents.type';

/** Own canvas listeners and the window listeners used while a pointer is pressed. */
export function bindCanvasInput(
  canvas: HTMLCanvasElement,
  releaseTarget: EventTarget,
  handle: (name: MouseEventName, event: MouseEvent) => void,
  hitResultClose: (event: MouseEvent) => boolean,
  closeResult: () => void
): () => void {
  const listeners: Array<readonly [string, EventListener]> = [];
  const listen = (type: string, listener: EventListener) => {
    listeners.push([type, listener]);
    canvas.addEventListener(type, listener);
  };
  const removeRelease = () => {
    releaseTarget.removeEventListener('pointerup', onRelease);
    releaseTarget.removeEventListener('pointercancel', onRelease);
  };
  const onRelease = (event: Event) => {
    removeRelease();
    handle('MouseUp', event as MouseEvent);
  };
  listen('pointerdown', (event) => {
    handle('MouseDown', event as MouseEvent);
    releaseTarget.addEventListener('pointerup', onRelease);
    releaseTarget.addEventListener('pointercancel', onRelease);
  });
  listen('pointermove', (event) => {
    handle('MouseMove', event as MouseEvent);
    canvas.style.cursor = hitResultClose(event as MouseEvent) ? 'pointer' : '';
  });
  listen('dblclick', (event) => handle('DblClick', event as MouseEvent));
  listen('contextmenu', (event) => event.preventDefault());
  listen('click', (event) => {
    if (hitResultClose(event as MouseEvent)) closeResult();
  });
  return () => {
    removeRelease();
    for (const [type, listener] of listeners) canvas.removeEventListener(type, listener);
  };
}
