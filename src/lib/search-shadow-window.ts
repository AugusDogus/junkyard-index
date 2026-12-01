import { NEXT_SEARCH_WINDOW } from "./search-observation-period";

const hour = 3_600_000;
export const SHADOW_DURATION = 48 * hour;
export const SHADOW_RETENTION = 72 * hour;

// A legacy, explicitly configured start keeps its original hourly UTC contract.
export function shadowSchedule(
  first: string | undefined,
  next: string | undefined,
) {
  return next === "2026-12-03T00:00:00Z"
    ? ({ first, next: NEXT_SEARCH_WINDOW } as const)
    : first;
}
export type ShadowSchedule = ReturnType<typeof shadowSchedule>;

export const browserShadowSchedule = shadowSchedule(
  process.env.NEXT_PUBLIC_BUYER_SHADOW_START_UTC,
  process.env.NEXT_PUBLIC_BUYER_SHADOW_NEXT_START_UTC,
);
export const ssrShadowSchedule = () =>
  shadowSchedule(
    process.env.BUYER_SSR_WITNESS_START_UTC,
    process.env.BUYER_SSR_WITNESS_NEXT_START_UTC,
  );

export function shadowStart(value: ShadowSchedule, now: number): number | null {
  if (typeof value === "object") {
    return (
      shadowStart(value.first, now) ??
      (now >= value.next && now < value.next + SHADOW_DURATION
        ? value.next
        : null)
    );
  }
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(value)) return null;
  const start = Date.parse(value);
  if (
    !Number.isFinite(start) ||
    new Date(start).toISOString().replace(".000Z", "Z") !== value
  )
    return null;
  return now >= start && now < start + SHADOW_DURATION ? start : null;
}
