// Primitive checks are shared with local replays and Fair storage. Room payloads
// additionally reject control characters and have their own wire limits.
export { isFiniteNumber, isIntegerInRange, isRecord, isSafeInteger, type RecordLike } from '../../utils/validation';

export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if ((codePoint >= 0 && codePoint <= 0x1f) || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  }
  return false;
}

export function isBoundedString(value: unknown, maximum: number, allowEmpty = false): value is string {
  return (
    typeof value === 'string' &&
    (allowEmpty || value.length > 0) &&
    value.length <= maximum &&
    !hasControlCharacter(value)
  );
}

/** Decode optional fields without confusing an absent value with an invalid one. */
export function parseOptional<T>(value: unknown, parse: (input: unknown) => T | null): T | undefined | null {
  return value === undefined ? undefined : parse(value);
}

export function isOptional<T>(value: unknown, validate: (input: unknown) => input is T): value is T | undefined {
  return value === undefined || validate(value);
}
