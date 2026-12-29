import Box2DFactory from 'box2d-wasm';

export type Box2DModule = typeof Box2D & EmscriptenModule;

let box2dModulePromise: Promise<Box2DModule> | null = null;

export function loadBox2D(): Promise<Box2DModule> {
  if (!box2dModulePromise) {
    box2dModulePromise = Box2DFactory().catch((error) => {
      box2dModulePromise = null;
      throw error;
    });
  }
  return box2dModulePromise;
}
