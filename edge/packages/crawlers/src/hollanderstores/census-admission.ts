import type { HollanderPage } from "./roster.ts";
import { assessHollanderRow, hollanderIdentity } from "./vehicle.ts";
import { hollanderVin } from "./vin.ts";
import type { HollanderYard } from "./yards.ts";

type Vehicle = Extract<ReturnType<typeof assessHollanderRow>, { kind: "accepted" }>["vehicle"];

export interface StagedHollanderYard {
  code: string;
  vehicles: Vehicle[];
  observedVins: string[];
  warnings: string[];
}

export function preservedReason(reason: string) {
  return reason.length <= 4000 ? reason : reason.slice(0, 3999) + "…";
}

export function assessHollanderYard(
  yard: HollanderYard,
  page: HollanderPage,
  decodedMake: (vin: string) => string | null | undefined,
  currentYear: number,
  conflicts: ReadonlySet<string>,
) {
  const vehicles = new Map<string, Vehicle>();
  const observations = new Set<string>();
  const warnings: string[] = [];
  const tally = { code: yard.code, accepted: 0, rejected: 0, duplicates: 0, total: page.total };

  for (const row of page.rows) {
    const vin = hollanderVin(row.vin);
    const lookup = vin ? decodedMake(vin) : undefined;

    if (vin && !row.make?.trim() && lookup === undefined)
      throw new Error("Hollander VIN cache/decode returned missing or foreign identities");
    const identity = hollanderIdentity(row.vin);

    const a = assessHollanderRow(
      yard,
      row,
      lookup ?? null,
      currentYear,
      identity !== null && conflicts.has(identity),
    );

    if (a.warning !== null) warnings.push(a.warning);

    if (a.kind === "rejected") {
      tally.rejected++;

      if (a.identity !== null) observations.add(a.identity);
    } else if (vehicles.has(a.vehicle.vin)) tally.duplicates++;
    else {
      vehicles.set(a.vehicle.vin, a.vehicle);
      tally.accepted++;
    }
  }

  const errors: string[] = [];

  if (tally.accepted < yard.minimum)
    errors.push(`${yard.name} accepted ${tally.accepted}; minimum ${yard.minimum}`);

  if (tally.rejected / tally.total > 0.1) errors.push(yard.name + " rejection ratio exceeds 10%");

  if (tally.duplicates / tally.total > 0.25)
    errors.push(yard.name + " duplicate ratio exceeds 25%");

  if (errors.length)
    return {
      kind: "preserved" as const,
      tally,
      reason: preservedReason(
        `${errors.join("; ")} (${yard.code}: ${tally.accepted} accepted, ${tally.rejected} rejected, ${tally.duplicates} duplicates of ${tally.total} listed). This yard publishes nothing this run and its previously published inventory is preserved; the next daily crawl checks it again.`,
      ),
    };

  return {
    kind: "accepted" as const,
    tally,
    stage: {
      code: yard.code,
      vehicles: [...vehicles.values()],
      observedVins: [...observations],
      warnings,
    },
  };
}
