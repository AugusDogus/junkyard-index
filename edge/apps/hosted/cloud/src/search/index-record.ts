import { projectVehicle, type Vehicle, type Yard } from "@junkyard-index/inventory";

export function indexRecord(vehicle: typeof Vehicle.Type, yard: typeof Yard.Type) {
  const {
    firstSeenAt,
    vinPositionTokens,
    vinPrefixes: _prefixes,
    searchTokens,
    makeAliases,
    drivetrain,
    transmissionKind,
    engineSpecs,
    trimLower,
    ...card
  } = projectVehicle(vehicle, yard);

  const folded = makeAliases.map((name) =>
    name.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US"),
  );

  const words = [card.make, card.model, card.sourceModel, ...makeAliases, card.year, card.color]
    .filter((value) => value !== null)
    .join(" ");

  return {
    vin: card.objectID,
    search_vin: card.vin.trim().toUpperCase(),
    source: card.source,
    location_code: card.locationCode,
    service: card.yardServiceType,
    make: card.make,
    make_aliases: [...new Set(folded)].sort(),
    year: card.year,
    color: card.color,
    known: card.arrivalDateKnown,
    arrival_ts: card.availableDateTs,
    first_seen: firstSeenAt,
    alert_eligible: card.firstSighting === "arrival",
    vin_tokens: vinPositionTokens,
    search_tokens: searchTokens,
    words,
    card,
    drivetrain,
    transmission_kind: transmissionKind,
    engine_specs: [...engineSpecs],
    trim_lower: trimLower,
  };
}
