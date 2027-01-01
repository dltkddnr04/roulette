import type { RecordLike } from './guards';

type Decoder<T> = (value: RecordLike) => T | null;

/** Every discriminant must have a decoder returning its own message type. */
export type MessageDecoders<T extends { type: string }> = {
  [K in T['type']]: Decoder<Extract<T, { type: K }>>;
};

/** Constant-time dispatch. Inherited property names are never message types. */
export function decodeByType<T extends { type: string }>(value: RecordLike, decoders: MessageDecoders<T>): T | null {
  // Object.hasOwn is unavailable on the ES2017 target.
  // biome-ignore lint/suspicious/noPrototypeBuiltins: use the safe ES2017 own-property check
  if (typeof value.type !== 'string' || !Object.prototype.hasOwnProperty.call(decoders, value.type)) return null;
  const decoder = (decoders as Record<string, Decoder<T>>)[value.type];
  return decoder(value);
}
