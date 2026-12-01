/** Reading JSON in tests: parsed text stays `unknown` until a test names what it reads. */

/** True for a JSON object: not null and not an array. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON text that must be an object, typed for reading its fields; anything else throws. */
export function jsonObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`not a JSON object: ${text.slice(0, 80)}`);
  return parsed;
}

/** A parsed JSON value that must be an array; anything else throws. */
export function jsonArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error(`not a JSON array: ${JSON.stringify(value)}`);
  return value;
}

/** The value at `path` (keys and array indexes) in a parsed JSON value, or undefined. */
export function at(value: unknown, ...path: (string | number)[]): unknown {
  return path.reduce<unknown>(
    (v, key) => (typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined),
    value,
  );
}
