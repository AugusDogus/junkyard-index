import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import { LuckyselfserveRecordSchema } from "./luckyselfserve-parser";
import {
  LUCKYSELFSERVE_PAGE_SIZE,
  LUCKYSELFSERVE_YARD,
} from "./luckyselfserve-yard-metadata";

export const LUCKYSELFSERVE_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const LUCKYSELFSERVE_MAX_RECORDS = 10_000;
export const LUCKYSELFSERVE_MAX_PAGES = 500;

const scope = fingerprint([
  LUCKYSELFSERVE_YARD,
  "luckyselfserve-admin-ajax-catalog-v1",
]);

const catalogBodySchema = z
  .object({
    source: z.literal("luckyselfserve"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(LUCKYSELFSERVE_MAX_PAGES),
    expectedTotal: z
      .number()
      .int()
      .min(1)
      .max(LUCKYSELFSERVE_MAX_RECORDS)
      .nullable(),
    records: z
      .array(LuckyselfserveRecordSchema)
      .max(LUCKYSELFSERVE_MAX_RECORDS),
  })
  .strict();

const completeBodySchema = z
  .object({
    source: z.literal("luckyselfserve"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("complete"),
  })
  .strict();

const bodySchema = z.discriminatedUnion("phase", [
  catalogBodySchema,
  completeBodySchema,
]);

export type LuckyselfserveCatalogCursor = z.infer<typeof catalogBodySchema> & {
  checksum: string;
};
export type LuckyselfserveCompleteCursor = z.infer<
  typeof completeBodySchema
> & {
  checksum: string;
};
export type LuckyselfserveCursor =
  | LuckyselfserveCatalogCursor
  | LuckyselfserveCompleteCursor;

function validateInvariants(state: z.infer<typeof bodySchema>): void {
  if (state.phase === "complete") return;
  if (state.nextPage === 1) {
    if (state.expectedTotal !== null || state.records.length !== 0) {
      throw new Error(
        "Lucky's Self Serve initial cursor must have empty records and null expectedTotal",
      );
    }
  } else {
    if (state.expectedTotal === null) {
      throw new Error(
        "Lucky's Self Serve resumed cursor is missing expectedTotal",
      );
    }
    const expectedPrefix = (state.nextPage - 1) * LUCKYSELFSERVE_PAGE_SIZE;
    if (state.records.length !== expectedPrefix) {
      throw new Error(
        `Lucky's Self Serve cursor has ${state.records.length} records before page ${state.nextPage}; expected ${expectedPrefix}`,
      );
    }
    const lastPage = Math.ceil(state.expectedTotal / LUCKYSELFSERVE_PAGE_SIZE);
    if (state.nextPage > lastPage) {
      throw new Error(
        `Lucky's Self Serve cursor nextPage ${state.nextPage} exceeds lastPage ${lastPage}`,
      );
    }
  }
}

function checkpoint(input: unknown): LuckyselfserveCursor {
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
    LUCKYSELFSERVE_MAX_CURSOR_BYTES
  ) {
    throw new Error("Lucky's Self Serve checkpoint exceeds 4 MiB");
  }
  return cursor;
}

function parse(input: unknown): LuckyselfserveCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum) {
    throw new Error("Lucky's Self Serve checkpoint checksum changed");
  }
  return checked;
}

export const LuckyselfserveCursor = {
  initial: (): LuckyselfserveCatalogCursor => {
    const cursor = checkpoint({
      source: "luckyselfserve",
      version: 1,
      scope,
      phase: "catalog",
      nextPage: 1,
      expectedTotal: null,
      records: [],
    });
    if (cursor.phase !== "catalog") {
      throw new Error("Expected initial catalog cursor");
    }
    return cursor;
  },
  complete: (): LuckyselfserveCompleteCursor => {
    const cursor = checkpoint({
      source: "luckyselfserve",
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
  fromWire(raw: string): LuckyselfserveCursor {
    if (
      new TextEncoder().encode(raw).length > LUCKYSELFSERVE_MAX_CURSOR_BYTES
    ) {
      throw new Error("Lucky's Self Serve checkpoint wire exceeds 4 MiB");
    }
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: LuckyselfserveCursor): string =>
    JSON.stringify(parse(cursor)),
} as const;
