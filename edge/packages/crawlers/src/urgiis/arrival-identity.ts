import type { IisAssessment } from "./record.ts";

const eligible = (a: IisAssessment) =>
  a.reasons.length === 0 &&
  a.vin !== null &&
  a.year !== null &&
  a.nativeIdentity !== null &&
  a.destination !== null &&
  a.record.stock !== null;

function sameCarOtherMake(arrival: IisAssessment, model: IisAssessment) {
  if (
    arrival.year !== model.year ||
    arrival.record.stock !== model.record.stock ||
    arrival.nativeIdentity?.leaf !== model.nativeIdentity?.leaf
  )
    return false;
  const a = URL.parse(arrival.destination ?? "");
  const m = URL.parse(model.destination ?? "");

  if (!a || !m || a.origin !== m.origin) return false;
  const parts = a.pathname.split("/");
  const modelParts = m.pathname.split("/");

  // Assessed donor links are /STYLE/MAKE/MODEL/STOCK/YEAR.
  return (
    parts.length === modelParts.length &&
    parts.every((part, i) => (i === 2 ? part !== modelParts[i] : part === modelParts[i]))
  );
}

/** Resolve an arrival's alternate make only when its original link has one
 * uncontested VIN and exactly one model card establishes the same car. */
export function adoptModelIdentities(
  assessments: readonly IisAssessment[],
  modeled: ReadonlySet<number>,
) {
  const models = new Map<string, IisAssessment[]>();
  const linkOwners = new Map<string, string | null>();

  for (const [i, row] of assessments.entries()) {
    if (modeled.has(i) && row.vin !== null && eligible(row)) {
      const candidates = models.get(row.vin) ?? [];
      candidates.push(row);
      models.set(row.vin, candidates);
    }

    const owner = row.validVinClaims.length === 1 ? row.validVinClaims[0] : null;

    for (const link of row.nativeClaims.destinations) {
      const prior = linkOwners.get(link);
      linkOwners.set(link, prior === undefined || prior === owner ? (owner ?? null) : null);
    }
  }

  return assessments.map((arrival, i) => {
    if (
      modeled.has(i) ||
      arrival.vin === null ||
      !eligible(arrival) ||
      arrival.nativeClaims.destinations.some((link) => linkOwners.get(link) !== arrival.vin)
    )
      return arrival;
    const matches = models.get(arrival.vin)?.filter((m) => sameCarOtherMake(arrival, m));
    const model = matches?.[0];

    if (!model || matches?.length !== 1) return arrival;

    return {
      ...arrival,
      nativeIdentity: model.nativeIdentity,
      nativeClaims: {
        ...arrival.nativeClaims,
        makeModels: model.nativeClaims.makeModels,
        destinations: model.nativeClaims.destinations,
      },
      destination: model.destination,
    };
  });
}
