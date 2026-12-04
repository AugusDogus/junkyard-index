import {
  NEXT_SEARCH_WINDOW,
  DEC05_SEARCH_WINDOW,
} from "./search-observation-period";

const hour = 3_600_000;
export const SHADOW_DURATION = 48 * hour;
export const SHADOW_RETENTION = 72 * hour;

// A legacy, explicitly configured start keeps its original hourly UTC contract.
export function shadowSchedule(
  first: string | undefined,
  next: string | undefined,
  dec05?: string,
) {
  const starts = [];
  if (next === "2026-12-03T00:00:00Z") starts.push(NEXT_SEARCH_WINDOW);
  if (dec05 === "2026-12-05T00:00:00Z") starts.push(DEC05_SEARCH_WINDOW);
  return starts.length ? { first, starts } : first;
}
export type ShadowSchedule = ReturnType<typeof shadowSchedule>;

export const browserShadowSchedule = shadowSchedule(
  process.env.NEXT_PUBLIC_BUYER_SHADOW_START_UTC,
  process.env.NEXT_PUBLIC_BUYER_SHADOW_NEXT_START_UTC,
  process.env.NEXT_PUBLIC_BUYER_SHADOW_DEC05_START_UTC,
);
export const ssrShadowSchedule = () =>
  shadowSchedule(
    process.env.BUYER_SSR_WITNESS_START_UTC,
    process.env.BUYER_SSR_WITNESS_NEXT_START_UTC,
    process.env.BUYER_SSR_WITNESS_DEC05_START_UTC,
  );

export function shadowStart(value: ShadowSchedule, now: number): number | null {
  if (typeof value === "object") {
    return (
      shadowStart(value.first, now) ??
      value.starts.find(
        (start) => now >= start && now < start + SHADOW_DURATION,
      ) ??
      null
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
