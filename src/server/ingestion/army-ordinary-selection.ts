import { z } from "zod";

export function armyOrdinaryDay() {
  if (process.env.VERCEL_ENV !== "production") return null;
  const day = process.env.ARMY_ORDINARY_DAY;
  return day === undefined ? null : z.string().date().parse(day);
}
