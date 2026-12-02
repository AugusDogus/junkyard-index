import { Schema } from "effect";
import type { PullapartRow } from "./wire.ts";

const nullable = Schema.NullOr(Schema.String);

export const PullapartEnrichment = Schema.Struct({
  color: nullable,
  imageUrl: nullable,
  engine: nullable,
  trim: nullable,
  transmission: nullable,
});

export type PullapartEnrichment = typeof PullapartEnrichment.Type;

export const PullapartStoredEnrichment = Schema.Struct({
  ...PullapartEnrichment.fields,
  vin: Schema.String,
  source: Schema.String,
  stockNumber: nullable,
  locationCode: nullable,
});

export type PullapartStoredEnrichment = typeof PullapartStoredEnrichment.Type;

export function reusablePullapartEnrichment(
  row: PullapartRow,
  stored: PullapartStoredEnrichment | undefined,
  epochDay: number,
): PullapartEnrichment | null {
  if (
    !Number.isSafeInteger(epochDay) ||
    !stored ||
    stored.source !== "pullapart" ||
    stored.vin !== row.vin.trim() ||
    stored.stockNumber !== String(row.ticketID) ||
    stored.locationCode !== String(row.locID)
  )
    return null;
  let hash = 2166136261;

  for (let i = 0; i < stored.vin.length; i++)
    hash = Math.imul(hash ^ stored.vin.charCodeAt(i), 16777619);

  if (epochDay % 7 === (hash >>> 0) % 7) return null;
  const { color, imageUrl, engine, trim, transmission } = stored;

  return { color, imageUrl, engine, trim, transmission };
}
