import { z } from "zod";

export function partsGaloreScheduledDays() {
  const value = process.env.PARTSGALORE_SCHEDULED_DAYS;
  if (process.env.VERCEL_ENV !== "production" || value === undefined) return [];
  const days = z.array(z.string().date()).parse(value.split(","));
  if (new Set(days).size !== days.length)
    throw Error(
      "Parts Galore has a duplicate enrollment date. Assign each UTC day once.",
    );
  return days;
}
