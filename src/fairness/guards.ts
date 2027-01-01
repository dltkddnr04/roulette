import { FAIRNESS_MAX_NAME_LENGTH } from './model';

// A stored label must contain text. Its original whitespace is significant
// for replay and matching, and wire-level character restrictions do not apply.
export function isSafeString(value: unknown, maxLength: number = FAIRNESS_MAX_NAME_LENGTH): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

/** Validate the structured clone, including sparse slots. The draw verifies
 * range and uniqueness once the physical roster is known. */
export function isMarbleIdList(value: unknown): value is readonly number[] {
  if (!Array.isArray(value)) return false;
  for (const id of value) if (!Number.isSafeInteger(id) || id < 0) return false;
  return true;
}
