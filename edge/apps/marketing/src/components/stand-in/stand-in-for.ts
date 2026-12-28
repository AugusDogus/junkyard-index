import type { BodyType } from "@junkyard-index/inventory/search-card";
import type { DrawingId } from "./drawing-id.ts";
import { drawingFor } from "./drawing-index.ts";
import { writeNeeded } from "./page-art.ts";
import type { StandInCar } from "./picture.ts";

/** A picture whose drawing the catalog named. */
type ListedStandIn = StandInCar & { readonly drawing: DrawingId };

/** Shapes by listing ID. An ID missing from the map was not looked up, so its row gets no drawing. */
export type BodyTypes = ReadonlyMap<string, BodyType | null>;

interface Listed {
  readonly id: string;
  readonly make: string;
  readonly model: string;
  readonly year: number;
  readonly color: string | null;
  readonly addedBy: "yard" | "observed" | "first-seen";
  readonly addedAt: number;
}

/** The drawings a list needs in its page: only those of cars without a photo. */
export const neededForList = (
  cars: readonly { readonly id: string; readonly imageUrl: string | null }[],
  standIns: ReadonlyMap<string, ListedStandIn>,
) =>
  writeNeeded(
    cars.flatMap((car) => {
      const standIn = car.imageUrl?.trim() ? undefined : standIns.get(car.id);

      return standIn ? [standIn] : [];
    }),
  );

/** The picture for one listed car. */
export function standInFor(
  car: Listed,
  yard: { readonly source: string; readonly code: string; readonly state: string },
  bodies: BodyTypes,
): ListedStandIn | undefined {
  const body = bodies.get(car.id);

  if (body === undefined) return undefined;

  return {
    id: car.id,
    drawing: drawingFor({ ...car, body }),
    body,
    color: car.color,
    yard: `${yard.source}:${yard.code}`,
    state: yard.state,
    // Only the yard's own date sets a season, as on the search card.
    arrival: car.addedBy === "yard" ? new Date(car.addedAt).toISOString().slice(0, 10) : null,
  };
}
