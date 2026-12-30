/** Trakt parameters may contain reactive objects, dates and explicit undefined overrides. */
export function snapshotRequest<Value>(value: Value): Value;
export function snapshotRequest(value: unknown): unknown {
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(snapshotRequest);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, snapshotRequest(item)]));
}
