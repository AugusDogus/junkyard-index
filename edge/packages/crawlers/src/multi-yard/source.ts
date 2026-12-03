import { BYOT_YARDS } from "../byot/yard.ts";
import { IPULLUPULL_YARD_CODES } from "../ipullupull/controls.ts";

export const multiYardSources = {
  byot: { minimum: 1775, yardCodes: BYOT_YARDS.map(({ code }) => code) },
  ipullupull: { minimum: 3000, yardCodes: IPULLUPULL_YARD_CODES },
} as const;
