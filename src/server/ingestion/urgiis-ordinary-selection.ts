import { z } from "zod";
import { URGIIS_TENANTS } from "./urgiis-configuration";

const sender = z.enum(["vercel", "cloudflare"]);
const selection = z
  .object({ day: z.string().date(), senders: z.record(z.string(), sender) })
  .strict();
export type UrgiisSender = z.infer<typeof sender>;

export function urgiisOrdinarySelection() {
  const raw = process.env.URGIIS_ORDINARY_SENDERS;
  if (raw === undefined) return null;
  const value = selection.parse(JSON.parse(raw));
  const yards = Object.keys(value.senders);
  const selected = URGIIS_TENANTS.filter((tenant) =>
    yards.includes(tenant.yard.code),
  );
  if (!yards.length || yards.length !== selected.length)
    throw new Error(
      "URG ordinary senders must map generic physical yard codes to vercel or cloudflare.",
    );
  return { ...value, selected };
}
