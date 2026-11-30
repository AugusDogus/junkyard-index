const hour = 3_600_000;
export const SHADOW_DURATION = 48 * hour;
export const SHADOW_RETENTION = 72 * hour;
export function shadowStart(
  value: string | undefined,
  now: number,
): number | null {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(value)) return null;
  const start = Date.parse(value);
  if (
    !Number.isFinite(start) ||
    new Date(start).toISOString().replace(".000Z", "Z") !== value
  )
    return null;
  return now >= start && now < start + SHADOW_DURATION ? start : null;
}
