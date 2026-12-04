import { z } from "zod";

type ArmyEnrollment = { day: string; trigger: "ordinary" | "cron" };

export function armyEnrollments(): ArmyEnrollment[] {
  if (process.env.VERCEL_ENV !== "production") return [];
  const ordinary = process.env.ARMY_ORDINARY_DAY;
  const native = process.env.ARMY_SCHEDULED_DAYS;
  const entries: ArmyEnrollment[] = [];
  if (ordinary !== undefined)
    entries.push({
      day: z.string().date().parse(ordinary),
      trigger: "ordinary",
    });
  if (native !== undefined) {
    const days = z.array(z.string().date()).parse(native.split(","));
    for (const day of days) entries.push({ day, trigger: "cron" });
  }
  if (new Set(entries.map(({ day }) => day)).size !== entries.length)
    throw Error(
      "Army has duplicate enrollment dates. Assign each UTC day to one acquisition trigger.",
    );
  return entries;
}
