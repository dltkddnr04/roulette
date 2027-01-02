export type Json = Record<string, unknown>;
export function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}
export function field(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\p{Cc}]/u.test(value);
}
export type TwitchRequest = (
  action: string,
  data: Json,
  signal: AbortSignal
) => Promise<{ status: number; data: Json }>;
