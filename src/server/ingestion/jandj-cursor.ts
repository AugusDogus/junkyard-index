import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import { JandjDonorRecordSchema } from "./jandj-parser";
import { JANDJ_YARD } from "./jandj-yard-metadata";

export const JANDJ_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const JANDJ_MAX_DONORS = 15_000;
export const JANDJ_MAX_PAGES = 300;

const scope = fingerprint([JANDJ_YARD, "jandj-shopify-products-donors-v1"]);

const catalogBodySchema = z
  .object({
    source: z.literal("jandj"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(JANDJ_MAX_PAGES),
    productsProcessed: z.number().int().nonnegative(),
    productsWithoutVin: z.number().int().nonnegative(),
    donors: z.array(JandjDonorRecordSchema).max(JANDJ_MAX_DONORS),
  })
  .strict();

const completeBodySchema = z
  .object({
    source: z.literal("jandj"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("complete"),
  })
  .strict();

const bodySchema = z.discriminatedUnion("phase", [
  catalogBodySchema,
  completeBodySchema,
]);

export type JandjCatalogCursor = z.infer<typeof catalogBodySchema> & {
  checksum: string;
};
export type JandjCompleteCursor = z.infer<typeof completeBodySchema> & {
  checksum: string;
};
export type JandjCursor = JandjCatalogCursor | JandjCompleteCursor;

function validateInvariants(state: z.infer<typeof bodySchema>): void {
  if (state.phase === "complete") return;
  if (state.nextPage === 1) {
    if (
      state.productsProcessed !== 0 ||
      state.productsWithoutVin !== 0 ||
      state.donors.length !== 0
    ) {
      throw new Error(
        "J & J Auto Wrecking initial cursor must start with zero products and empty donors",
      );
    }
  } else if (state.productsProcessed === 0) {
    throw new Error(
      `J & J Auto Wrecking resumed cursor at page ${state.nextPage} cannot have zero processed products`,
    );
  }
  const seen = new Set<string>();
  for (const donor of state.donors) {
    if (seen.has(donor.vin)) {
      throw new Error(
        `J & J Auto Wrecking cursor contains duplicate donor VIN ${donor.vin}`,
      );
    }
    seen.add(donor.vin);
  }
}

function checkpoint(input: unknown): JandjCursor {
  const envelope = z
    .object({ checksum: z.string().optional() })
    .passthrough()
    .parse(input);
  const value = Object.fromEntries(
    Object.entries(envelope).filter(([key]) => key !== "checksum"),
  );
  const state = bodySchema.parse(value);
  validateInvariants(state);
  const cursor = { ...state, checksum: fingerprint(state) };
  if (
    new TextEncoder().encode(JSON.stringify(cursor)).length >
    JANDJ_MAX_CURSOR_BYTES
  ) {
    throw new Error("J & J Auto Wrecking checkpoint exceeds 4 MiB");
  }
  return cursor;
}

function parse(input: unknown): JandjCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum) {
    throw new Error("J & J Auto Wrecking checkpoint checksum changed");
  }
  return checked;
}

export const JandjCursor = {
  initial: (): JandjCatalogCursor => {
    const cursor = checkpoint({
      source: "jandj",
      version: 1,
      scope,
      phase: "catalog",
      nextPage: 1,
      productsProcessed: 0,
      productsWithoutVin: 0,
      donors: [],
    });
    if (cursor.phase !== "catalog") {
      throw new Error("Expected initial catalog cursor");
    }
    return cursor;
  },
  complete: (): JandjCompleteCursor => {
    const cursor = checkpoint({
      source: "jandj",
      version: 1,
      scope,
      phase: "complete",
    });
    if (cursor.phase !== "complete") {
      throw new Error("Expected terminal complete cursor");
    }
    return cursor;
  },
  checkpoint,
  parse,
  fromWire(raw: string): JandjCursor {
    if (new TextEncoder().encode(raw).length > JANDJ_MAX_CURSOR_BYTES) {
      throw new Error("J & J Auto Wrecking checkpoint wire exceeds 4 MiB");
    }
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: JandjCursor): string => JSON.stringify(parse(cursor)),
} as const;
