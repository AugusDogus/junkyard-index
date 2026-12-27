import type { BodyType } from "@junkyard-index/inventory/search-card";

/**
 * Names one drawing: a model ("ford_f150-1997"), a body type ("sedan"), or "covered" for a car
 * whose shape nobody told us.
 */
export type DrawingId = `${string}_${string}` | BodyType | "covered";

export const domId = (id: string) => `si-${id}`;
