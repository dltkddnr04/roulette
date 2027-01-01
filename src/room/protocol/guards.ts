export type RecordLike = Record<string, unknown>;

export function isRecord(value: unknown): value is RecordLike {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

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

export function isIntegerInRange(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return isSafeInteger(value) && value >= minimum && value <= maximum;
}

/** Decode optional fields without confusing an absent value with an invalid one. */
export function parseOptional<T>(value: unknown, parse: (input: unknown) => T | null): T | undefined | null {
  return value === undefined ? undefined : parse(value);
}

export function isOptional<T>(value: unknown, validate: (input: unknown) => input is T): value is T | undefined {
  return value === undefined || validate(value);
}
