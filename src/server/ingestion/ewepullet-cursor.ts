import { z } from "zod";
import { EwepulletRecordSchema } from "./ewepullet-parser";
import { EWEPULLET_YARD } from "./ewepullet-yard-metadata";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";

export const EWEPULLET_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const EWEPULLET_MAX_RECORDS = 15_000;
export const EWEPULLET_MAX_PAGES = 30;

const scope = fingerprint([EWEPULLET_YARD, "ewepullet-iis-upull-table-v1"]);

const catalogBodySchema = z
  .object({
    source: z.literal("ewepullet"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(EWEPULLET_MAX_PAGES),
    expectedLastPage: z
      .number()
      .int()
      .min(1)
      .max(EWEPULLET_MAX_PAGES)
      .nullable(),
    pagesFetched: z.number().int().nonnegative().max(EWEPULLET_MAX_PAGES),
    records: z.array(EwepulletRecordSchema).max(EWEPULLET_MAX_RECORDS),
  })
  .strict();

const completeBodySchema = z
  .object({
    source: z.literal("ewepullet"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("complete"),
  })
  .strict();

const bodySchema = z.discriminatedUnion("phase", [
  catalogBodySchema,
  completeBodySchema,
]);

export type EwepulletCatalogCursor = z.infer<typeof catalogBodySchema> & {
  checksum: string;
};
export type EwepulletCompleteCursor = z.infer<typeof completeBodySchema> & {
  checksum: string;
};
export type EwepulletCursor = EwepulletCatalogCursor | EwepulletCompleteCursor;

function validateInvariants(state: z.infer<typeof bodySchema>): void {
  if (state.phase === "complete") return;
  if (state.nextPage === 1) {
    if (
      state.pagesFetched !== 0 ||
      state.expectedLastPage !== null ||
      state.records.length !== 0
    ) {
      throw new Error(
        "Nordstrom's Ewe Pullet initial cursor must start with zero fetched pages and empty records",
      );
    }
    return;
  }
  if (state.pagesFetched !== state.nextPage - 1 || state.records.length === 0) {
    throw new Error(
      `Nordstrom's Ewe Pullet resumed cursor at page ${state.nextPage} has inconsistent progress (pagesFetched=${state.pagesFetched}, records=${state.records.length})`,
    );
  }
}

function checkpoint(input: unknown): EwepulletCursor {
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
    EWEPULLET_MAX_CURSOR_BYTES
  ) {
    throw new Error("Nordstrom's Ewe Pullet checkpoint exceeds 4 MiB");
  }
  return cursor;
}

function parse(input: unknown): EwepulletCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum) {
    throw new Error("Nordstrom's Ewe Pullet checkpoint checksum changed");
  }
  return checked;
}

export const EwepulletCursor = {
  initial: (): EwepulletCatalogCursor => {
    const cursor = checkpoint({
      source: "ewepullet",
      version: 1,
      scope,
      phase: "catalog",
      nextPage: 1,
      expectedLastPage: null,
      pagesFetched: 0,
      records: [],
    });
    if (cursor.phase !== "catalog") {
      throw new Error("Expected initial catalog cursor");
    }
    return cursor;
  },
  complete: (): EwepulletCompleteCursor => {
    const cursor = checkpoint({
      source: "ewepullet",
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
  fromWire(raw: string): EwepulletCursor {
    if (new TextEncoder().encode(raw).length > EWEPULLET_MAX_CURSOR_BYTES) {
      throw new Error("Nordstrom's Ewe Pullet checkpoint wire exceeds 4 MiB");
    }
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: EwepulletCursor): string => JSON.stringify(parse(cursor)),
} as const;
