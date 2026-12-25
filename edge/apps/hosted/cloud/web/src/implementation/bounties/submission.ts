import type { BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import { BountyDraftData, PullerProfileDraftData } from "@junkyard-index/marketing/intent-drafts";
import { Schema } from "effect";
import { Submission } from "../auth/submission.ts";

// The only actions that may finish by themselves after signing in. Offers, payments, accepting,
// cancelling and confirming are not here, so none of those can ever be stored and sent later.
const Form = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("post"), values: BountyDraftData }),
  Schema.Struct({ kind: Schema.Literal("profile"), values: PullerProfileDraftData }),
]);

export type BountySubmission = Submission<typeof Form.Type>;

export function parseDollarsToCents(raw: string): number {
  const num = Number(raw);

  if (!Number.isFinite(num) || num < 0) return 0;

  return Math.round(num * 100);
}

const optional = (text: string) => text.trim() || undefined;

function command({ id, form }: BountySubmission): BountyCommand {
  switch (form.kind) {
    case "post":
      return {
        action: "create_bounty",
        requestId: id,
        partName: form.values.partName,
        partNumber: optional(form.values.partNumber),
        yearMin: Number(form.values.yearMin),
        yearMax: Number(form.values.yearMax),
        make: form.values.make,
        model: form.values.model,
        trim: optional(form.values.trim),
        referenceVin: optional(form.values.referenceVin),
        preferredYard: optional(form.values.preferredYard),
        notes: optional(form.values.notes),
        destinationZip: form.values.destinationZip,
        deliveryPreference: form.values.deliveryPreference,
        bountyCents: parseDollarsToCents(form.values.bountyDollars),
        shippingCents: parseDollarsToCents(form.values.shippingDollars),
      };
    case "profile":
      return {
        action: "save_puller_profile",
        displayName: form.values.displayName,
        homeZip: form.values.homeZip,
        metroArea: form.values.metroArea,
        frequentYards: form.values.frequentYards,
        canShip: form.values.canShip,
        emailAlertsEnabled: form.values.emailAlertsEnabled,
        specialties: optional(form.values.specialties),
      };
  }
}

export const BountySubmission = { ...Submission.make("jyi:submission", Form), command } as const;
