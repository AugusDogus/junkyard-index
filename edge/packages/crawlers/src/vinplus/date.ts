import { Schema } from "effect";

export function calendarDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= 1886 &&
    year <= 2100 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

/** Preserve published offsets and fractional seconds. Naive timestamps supply a calendar day. */
export function vinplusPublicDate(raw: Schema.Json | undefined) {
  if (!Schema.is(Schema.String)(raw)) return null;

  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?)?$/.exec(
      raw,
    );

  if (!match) return null;

  const day = calendarDate(Number(match[1]), Number(match[2]), Number(match[3]));

  if (
    day === null ||
    (match[4] !== undefined &&
      (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59))
  )
    return null;

  const offset = match[7];

  if (offset === undefined) return { day, value: day };

  if (
    offset === "-00:00" ||
    (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59))
  )
    return null;

  return { day, value: raw };
}
