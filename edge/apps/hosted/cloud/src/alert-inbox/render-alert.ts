import type { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import type { HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import { AlertPreview, previewLimit } from "@junkyard-index/search/alert-preview";
import { Option, Schema } from "effect";

const { arrivalDate: _arrival, ...fields } = AlertPreview.fields;
const legacyVehicle = Schema.Struct({ ...fields, availableDate: Schema.String });

const payload = Schema.Struct({
  searchId: Schema.String,
  searchName: Schema.String,
  searchUrl: Schema.String,
  query: Schema.String,
  match: Schema.Struct({
    count: Schema.Natural.check(Schema.isGreaterThan(0)),
    previewVehicles: Schema.Array(Schema.Union([AlertPreview, legacyVehicle])).check(
      Schema.isMaxLength(previewLimit),
    ),
  }),
}).check(Schema.makeFilter(({ match }) => match.count >= match.previewVehicles.length));

export type RenderVehicle = typeof AlertPreview.Type;

export interface RenderAlert {
  readonly searchId: string;
  readonly searchName: string;
  readonly searchUrl: string;
  readonly query: string;
  readonly match: { readonly count: number; readonly previewVehicles: readonly RenderVehicle[] };
}

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(payload), {
  onExcessProperty: "error",
});

export function decodeRenderAlert(input: string): RenderAlert {
  const parsed = decode(input);

  if (Option.isNone(parsed)) throw Error("Invalid saved search alert payload.");
  const { match, ...search } = parsed.value;

  const previewVehicles = match.previewVehicles.map((v): RenderVehicle => {
    if ("arrivalDate" in v) return v;
    const { availableDate, ...vehicle } = v;

    return {
      ...vehicle,
      arrivalDate: Number.isFinite(Date.parse(availableDate))
        ? { kind: "yard", date: availableDate }
        : { kind: "unknown" },
    };
  });

  return { ...search, match: { count: match.count, previewVehicles } };
}

export function destination(
  vehicle: RenderVehicle,
  hidden: readonly IngestionSource[],
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const yardHidden = hiddenYards.some(
    (yard) => yard.source === vehicle.source && yard.code === vehicle.locationCode,
  );

  if (hidden.includes(vehicle.source) || yardHidden)
    return {
      kind: "unavailable",
      explanation:
        "This yard's website is temporarily unavailable. Use the VIN and yard to identify this vehicle.",
    } as const;

  return VehicleDestination.resolve(vehicle);
}

export function vehicleIdentifier(
  vehicle: Pick<RenderVehicle, "vin" | "stockNumber" | "row" | "space">,
): { readonly label: "VIN" | "Stock # / Row"; readonly value: string } | null {
  const vin = VehicleKey.displayVin(vehicle.vin)?.trim() ?? "";

  if (vin) return { label: "VIN", value: vin };

  const stock = vehicle.stockNumber.trim();
  const row = vehicle.row.trim();
  const space = vehicle.space.trim();

  const parts = [
    stock ? `Stock #${stock}` : "",
    row ? `Row ${row}${space ? `, Space ${space}` : ""}` : "",
  ].filter(Boolean);

  return parts.length > 0 ? { label: "Stock # / Row", value: parts.join(" / ") } : null;
}

export function combineAlerts(intents: readonly { id: string; payload: RenderAlert }[]) {
  const bySearch = new Map<string, RenderAlert>();

  for (const { payload: alert } of [...intents].sort((a, b) => a.id.localeCompare(b.id))) {
    const prior = bySearch.get(alert.searchId);

    if (!prior) bySearch.set(alert.searchId, alert);
    else
      bySearch.set(alert.searchId, {
        ...alert,
        match: {
          count: prior.match.count + alert.match.count,
          previewVehicles: [...prior.match.previewVehicles, ...alert.match.previewVehicles].slice(
            0,
            previewLimit,
          ),
        },
      });
  }

  return [...bySearch.values()];
}
