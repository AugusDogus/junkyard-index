import { z } from "zod";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";
import { LomocaRecordSchema } from "./lomoca-parser";
import { LOMOCA_PAGE_SIZE, LOMOCA_YARD } from "./lomoca-yard-metadata";

export const LOMOCA_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const LOMOCA_MAX_RECORDS = 10_000;
export const LOMOCA_MAX_PAGES = 200;

const scope = fingerprint([LOMOCA_YARD, "lomoca-hny-trucks-catalog-v1"]);

const catalogBodySchema = z
  .object({
    source: z.literal("lomoca"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(LOMOCA_MAX_PAGES),
    expectedTotal: z
      .number()
      .int()
      .min(1)
      .max(LOMOCA_MAX_RECORDS)
      .nullable(),
    records: z.array(LomocaRecordSchema).max(LOMOCA_MAX_RECORDS),
  })
  .strict();

const completeBodySchema = z
  .object({
    source: z.literal("lomoca"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("complete"),
  })
  .strict();

const bodySchema = z.discriminatedUnion("phase", [
  catalogBodySchema,
  completeBodySchema,
]);

export type LomocaCatalogCursor = z.infer<typeof catalogBodySchema> & {
  checksum: string;
};
export type LomocaCompleteCursor = z.infer<typeof completeBodySchema> & {
  checksum: string;
};
export type LomocaCursor = LomocaCatalogCursor | LomocaCompleteCursor;

function validateInvariants(state: z.infer<typeof bodySchema>): void {
  if (state.phase === "complete") return;
  if (state.nextPage === 1) {
    if (state.expectedTotal !== null || state.records.length !== 0) {
      throw new Error(
        "Lomoca initial cursor must have empty records and null expectedTotal",
      );
    }
  } else {
    if (state.expectedTotal === null) {
      throw new Error("Lomoca resumed cursor is missing expectedTotal");
    }
    const expectedPrefix = (state.nextPage - 1) * LOMOCA_PAGE_SIZE;
    if (state.records.length !== expectedPrefix) {
      throw new Error(
        `Lomoca cursor has ${state.records.length} records before page ${state.nextPage}; expected ${expectedPrefix}`,
      );
    }
    const lastPage = Math.ceil(state.expectedTotal / LOMOCA_PAGE_SIZE);
    if (state.nextPage > lastPage) {
      throw new Error(
        `Lomoca cursor nextPage ${state.nextPage} exceeds lastPage ${lastPage}`,
      );
    }
  }
}

function checkpoint(input: unknown): LomocaCursor {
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
    LOMOCA_MAX_CURSOR_BYTES
  ) {
    throw new Error("Lomoca checkpoint exceeds 4 MiB");
  }
  return cursor;
}

function parse(input: unknown): LomocaCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum) {
    throw new Error("Lomoca checkpoint checksum changed");
  }
  return checked;
}

function fromWire(raw: string): LomocaCursor {
  if (new TextEncoder().encode(raw).length > LOMOCA_MAX_CURSOR_BYTES) {
    throw new Error("Lomoca wire checkpoint exceeds 4 MiB");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(
      `Lomoca wire checkpoint is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return parse(parsed);
}

function serialize(cursor: LomocaCursor): string {
  const checked = parse(cursor);
  const raw = JSON.stringify(checked);
  if (new TextEncoder().encode(raw).length > LOMOCA_MAX_CURSOR_BYTES) {
    throw new Error("Lomoca serialized checkpoint exceeds 4 MiB");
  }
  return raw;
}

function initial(): LomocaCatalogCursor {
  return checkpoint({
    source: "lomoca",
    version: 1,
    scope,
    phase: "catalog",
    nextPage: 1,
    expectedTotal: null,
    records: [],
  }) as LomocaCatalogCursor;
}

function complete(): LomocaCompleteCursor {
  return checkpoint({
    source: "lomoca",
    version: 1,
    scope,
    phase: "complete",
  }) as LomocaCompleteCursor;
}

export const LomocaCursor = {
  scope,
  initial,
  complete,
  checkpoint,
  parse,
  fromWire,
  serialize,
} as const;
