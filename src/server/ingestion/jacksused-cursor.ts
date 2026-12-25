import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import { JacksusedRecordSchema } from "./jacksused-parser";
import { JACKSUSED_PAGE_SIZE, JACKSUSED_YARD } from "./jacksused-yard-metadata";

export const JACKSUSED_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const JACKSUSED_MAX_RECORDS = 15_000;
export const JACKSUSED_MAX_PAGES = 150;

const scope = fingerprint([JACKSUSED_YARD, "jacksused-public-vehicles-v1"]);

const catalogBodySchema = z
  .object({
    source: z.literal("jacksused"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(JACKSUSED_MAX_PAGES),
    expectedTotal: z
      .number()
      .int()
      .min(1)
      .max(JACKSUSED_MAX_RECORDS)
      .nullable(),
    records: z.array(JacksusedRecordSchema).max(JACKSUSED_MAX_RECORDS),
  })
  .strict();

const completeBodySchema = z
  .object({
    source: z.literal("jacksused"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("complete"),
  })
  .strict();

const bodySchema = z.discriminatedUnion("phase", [
  catalogBodySchema,
  completeBodySchema,
]);

export type JacksusedCatalogCursor = z.infer<typeof catalogBodySchema> & {
  checksum: string;
};
export type JacksusedCompleteCursor = z.infer<typeof completeBodySchema> & {
  checksum: string;
};
export type JacksusedCursor = JacksusedCatalogCursor | JacksusedCompleteCursor;

function validateInvariants(state: z.infer<typeof bodySchema>): void {
  if (state.phase === "complete") return;
  if (state.nextPage === 1) {
    if (state.expectedTotal !== null || state.records.length !== 0) {
      throw new Error(
        "Jack's Used Auto Parts initial cursor must have empty records and null expectedTotal",
      );
    }
  } else {
    if (state.expectedTotal === null) {
      throw new Error(
        "Jack's Used Auto Parts resumed cursor is missing expectedTotal",
      );
    }
    const expectedPrefix = (state.nextPage - 1) * JACKSUSED_PAGE_SIZE;
    if (state.records.length !== expectedPrefix) {
      throw new Error(
        `Jack's Used Auto Parts cursor has ${state.records.length} records before page ${state.nextPage}; expected ${expectedPrefix}`,
      );
    }
    const lastPage = Math.ceil(state.expectedTotal / JACKSUSED_PAGE_SIZE);
    if (state.nextPage > lastPage) {
      throw new Error(
        `Jack's Used Auto Parts cursor nextPage ${state.nextPage} exceeds lastPage ${lastPage}`,
      );
    }
  }
}

function checkpoint(input: unknown): JacksusedCursor {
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
    JACKSUSED_MAX_CURSOR_BYTES
  ) {
    throw new Error("Jack's Used Auto Parts checkpoint exceeds 4 MiB");
  }
  return cursor;
}

function parse(input: unknown): JacksusedCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum) {
    throw new Error("Jack's Used Auto Parts checkpoint checksum changed");
  }
  return checked;
}

function fromWire(raw: string): JacksusedCursor {
  if (new TextEncoder().encode(raw).length > JACKSUSED_MAX_CURSOR_BYTES) {
    throw new Error("Jack's Used Auto Parts wire checkpoint exceeds 4 MiB");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(
      `Jack's Used Auto Parts wire checkpoint is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return parse(parsed);
}

function serialize(cursor: JacksusedCursor): string {
  const checked = parse(cursor);
  const raw = JSON.stringify(checked);
  if (new TextEncoder().encode(raw).length > JACKSUSED_MAX_CURSOR_BYTES) {
    throw new Error(
      "Jack's Used Auto Parts serialized checkpoint exceeds 4 MiB",
    );
  }
  return raw;
}

function initial(): JacksusedCatalogCursor {
  return checkpoint({
    source: "jacksused",
    version: 1,
    scope,
    phase: "catalog",
    nextPage: 1,
    expectedTotal: null,
    records: [],
  }) as JacksusedCatalogCursor;
}

function complete(): JacksusedCompleteCursor {
  return checkpoint({
    source: "jacksused",
    version: 1,
    scope,
    phase: "complete",
  }) as JacksusedCompleteCursor;
}

export const JacksusedCursor = {
  scope,
  initial,
  complete,
  checkpoint,
  parse,
  fromWire,
  serialize,
} as const;
