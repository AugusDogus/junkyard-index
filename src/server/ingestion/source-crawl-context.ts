import { z } from "zod";
import { Yard } from "~/lib/yard";
import type { KernelUsageEntry } from "./kernel-usage-store";

const nullableString = z.string().nullable();

export const PullapartEnrichmentTupleSchema = z.tuple([
  z.string().min(1),
  nullableString,
  z.string(),
  nullableString,
  nullableString,
  nullableString,
  nullableString,
  nullableString,
]);

export type PullapartEnrichmentTuple = z.infer<
  typeof PullapartEnrichmentTupleSchema
>;

export const UpullRPartsHistoryTupleSchema = z.tuple([
  z.string().min(1),
  z.string(),
  nullableString,
  nullableString,
  z.string(),
  nullableString,
  z.number().nullable(),
]);

export type UpullRPartsHistoryTuple = z.infer<
  typeof UpullRPartsHistoryTupleSchema
>;

export const KernelUsageEntrySchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  mode: z.enum(["headless", "headful"]),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
}) satisfies z.ZodType<KernelUsageEntry>;

export const DurableSourceCrawlContextSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pullapart"),
    rows: z.array(PullapartEnrichmentTupleSchema),
  }),
  z.object({
    kind: z.literal("upullrparts"),
    publishedDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    rows: z.array(UpullRPartsHistoryTupleSchema),
  }),
  z.object({
    kind: z.literal("pullnsave"),
    yards: z.array(z.unknown()),
  }),
  z.object({
    kind: z.literal("hollanderstores"),
    vinMakes: z.record(z.string(), z.string()),
  }),
]);

export type DurableSourceCrawlContext =
  | {
      readonly kind: "pullapart";
      readonly rows: readonly PullapartEnrichmentTuple[];
    }
  | {
      readonly kind: "upullrparts";
      readonly publishedDay: string | null;
      readonly rows: readonly UpullRPartsHistoryTuple[];
    }
  | {
      readonly kind: "pullnsave";
      readonly yards: readonly Yard[];
    }
  | {
      readonly kind: "hollanderstores";
      readonly vinMakes: Readonly<Record<string, string>>;
    };

export function parseDurableSourceCrawlContext(
  value: unknown,
): DurableSourceCrawlContext | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = DurableSourceCrawlContextSchema.parse(value);
  if (parsed.kind !== "pullnsave") return parsed;
  const yards: Yard[] = [];
  for (const raw of parsed.yards) {
    const yard = Yard.parse(raw);
    if (!yard.success) {
      throw new Error(
        `Invalid Pull-N-Save cached yard in sourceContext: ${yard.error.message}`,
      );
    }
    yards.push(yard.data);
  }
  return { kind: "pullnsave", yards };
}
