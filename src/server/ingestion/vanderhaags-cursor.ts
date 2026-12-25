import { z } from "zod";
import { inventoryCheckpointFingerprint } from "./inventory-checkpoint-fingerprint";
import type { VanderHaagsDonor } from "./vanderhaags-catalog";
import { VanderHaagsCensusSchema } from "./vanderhaags-census";

export const VANDERHAAGS_MAX_CATALOG_RESYNCS = 5;

const source = z.literal("vanderhaags");

const imageUrlSchema = z
  .string()
  .max(500)
  .refine((value) => {
    const parsed = URL.parse(value);
    return (
      parsed?.origin === "https://pix.vanderhaags.com" &&
      !parsed.username &&
      !parsed.password
    );
  }, "Invalid Vander Haags donor image URL");

/** Compact wire tuple for a validated catalog donor:
 * `[id, title, stock, yard, image]`. `path` is always `/detailview.php?part=${id}`. */
export const VanderHaagsSnapshotDonorSchema = z.tuple([
  z.string().regex(/^[1-9]\d{0,9}$/),
  z.string().regex(/^\d{4} .+ Parts Unit: Truck (?:Dsl Sa|Dsl Ta|Gas)$/i),
  z.string().regex(/^\S+$/),
  z.string().regex(/^.+, [A-Z]{2}$/),
  imageUrlSchema.nullable(),
]);
export type VanderHaagsSnapshotDonor = z.infer<
  typeof VanderHaagsSnapshotDonorSchema
>;

export function encodeVanderHaagsDonor(
  donor: VanderHaagsDonor,
): VanderHaagsSnapshotDonor {
  return [donor.id, donor.title, donor.stock, donor.yard, donor.image];
}

export function decodeVanderHaagsDonor(
  tuple: VanderHaagsSnapshotDonor,
): VanderHaagsDonor {
  const [id, title, stock, yard, image] = tuple;
  return {
    id,
    path: "/detailview.php?part=" + id,
    title,
    stock,
    yard,
    image,
  };
}

function snapshotChecksum(input: {
  readonly catalogHash: string;
  readonly donors: readonly VanderHaagsSnapshotDonor[];
  readonly resyncs: number;
}): string {
  return inventoryCheckpointFingerprint([
    input.catalogHash,
    input.donors,
    input.resyncs,
  ]);
}

const detailsCursorSchema = z
  .object({
    source,
    phase: z.literal("details"),
    catalogHash: z.string().regex(/^[a-f0-9]{64}$/),
    donors: z.array(VanderHaagsSnapshotDonorSchema).min(1).max(10_000),
    offset: z.number().int().nonnegative().max(10_000),
    resyncs: z
      .number()
      .int()
      .nonnegative()
      .max(VANDERHAAGS_MAX_CATALOG_RESYNCS),
    snapshotChecksum: z.string().regex(/^[a-f0-9]{8}$/),
    census: VanderHaagsCensusSchema,
  })
  .strict();

export const VanderHaagsCursorSchema = z
  .discriminatedUnion("phase", [
    z.object({ source, phase: z.literal("start") }).strict(),
    // Pre-incremental terminal checkpoints remain readable but cannot seed carry.
    z
      .object({
        source,
        phase: z.literal("complete"),
        census: VanderHaagsCensusSchema.optional(),
      })
      .strict(),
    detailsCursorSchema,
  ])
  .refine(
    (c) =>
      c.phase !== "details" ||
      (c.offset <= c.donors.length &&
        c.snapshotChecksum === snapshotChecksum(c) &&
        new Set(c.donors.map((d) => d[0])).size === c.donors.length),
    "Vander Haags catalog snapshot checkpoint is inconsistent or corrupted",
  )
  .refine(
    (c) =>
      new TextEncoder().encode(JSON.stringify(c)).byteLength <= 8 * 1024 * 1024,
    "Vander Haags checkpoint exceeds 8 MiB",
  );
export type VanderHaagsCursor = z.infer<typeof VanderHaagsCursorSchema>;
export type VanderHaagsDetailsCursor = Extract<
  VanderHaagsCursor,
  { phase: "details" }
>;
export const VanderHaagsCursor = {
  initial: { source: "vanderhaags", phase: "start" } as const,
  details(input: {
    readonly catalogHash: string;
    readonly donors: readonly VanderHaagsDonor[];
    readonly offset: number;
    readonly resyncs: number;
    readonly census: VanderHaagsDetailsCursor["census"];
  }): VanderHaagsDetailsCursor {
    const encoded = input.donors.map(encodeVanderHaagsDonor);
    const parsed = VanderHaagsCursorSchema.parse({
      source: "vanderhaags",
      phase: "details",
      catalogHash: input.catalogHash,
      donors: encoded,
      offset: input.offset,
      resyncs: input.resyncs,
      snapshotChecksum: snapshotChecksum({
        catalogHash: input.catalogHash,
        donors: encoded,
        resyncs: input.resyncs,
      }),
      census: input.census,
    });
    if (parsed.phase !== "details")
      throw new Error("Expected Vander Haags details cursor");
    return parsed;
  },
} as const;
