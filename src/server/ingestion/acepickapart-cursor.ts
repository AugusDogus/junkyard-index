import { z } from "zod";
import { AcepickapartRecordSchema } from "./acepickapart-parser";
import { ACEPICKAPART_YARD } from "./acepickapart-yard-metadata";
import { inventoryCheckpointFingerprint as fingerprint } from "./inventory-checkpoint-fingerprint";

export const ACEPICKAPART_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const ACEPICKAPART_MAX_RECORDS = 15_000;
export const ACEPICKAPART_MAX_MAKES = 200;

const scope = fingerprint([ACEPICKAPART_YARD, "acepickapart-ajax-make-v1"]);

const makesBodySchema = z
  .object({
    source: z.literal("acepickapart"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("makes"),
  })
  .strict();

const catalogBodySchema = z
  .object({
    source: z.literal("acepickapart"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("catalog"),
    makes: z
      .array(z.string().min(1).max(100))
      .min(1)
      .max(ACEPICKAPART_MAX_MAKES),
    nextMakeIndex: z.number().int().min(0).max(ACEPICKAPART_MAX_MAKES),
    records: z.array(AcepickapartRecordSchema).max(ACEPICKAPART_MAX_RECORDS),
  })
  .strict();

const completeBodySchema = z
  .object({
    source: z.literal("acepickapart"),
    version: z.literal(1),
    scope: z.literal(scope),
    phase: z.literal("complete"),
  })
  .strict();

const bodySchema = z.discriminatedUnion("phase", [
  makesBodySchema,
  catalogBodySchema,
  completeBodySchema,
]);

export type AcepickapartMakesCursor = z.infer<typeof makesBodySchema> & {
  checksum: string;
};
export type AcepickapartCatalogCursor = z.infer<typeof catalogBodySchema> & {
  checksum: string;
};
export type AcepickapartCompleteCursor = z.infer<typeof completeBodySchema> & {
  checksum: string;
};
export type AcepickapartCursor =
  | AcepickapartMakesCursor
  | AcepickapartCatalogCursor
  | AcepickapartCompleteCursor;

function validateInvariants(state: z.infer<typeof bodySchema>): void {
  if (state.phase !== "catalog") return;
  if (new Set(state.makes).size !== state.makes.length) {
    throw new Error("Ace Pick-A-Part cursor contains duplicate make entries");
  }
  if (state.nextMakeIndex >= state.makes.length) {
    throw new Error(
      `Ace Pick-A-Part cursor nextMakeIndex ${state.nextMakeIndex} exceeds make count ${state.makes.length}`,
    );
  }
  if (state.nextMakeIndex === 0 && state.records.length !== 0) {
    throw new Error(
      "Ace Pick-A-Part catalog cursor must have empty records before make index 0",
    );
  }
}

function checkpoint(input: unknown): AcepickapartCursor {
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
    ACEPICKAPART_MAX_CURSOR_BYTES
  ) {
    throw new Error("Ace Pick-A-Part checkpoint exceeds 4 MiB");
  }
  return cursor;
}

function parse(input: unknown): AcepickapartCursor {
  const v = z.object({ checksum: z.string() }).passthrough().parse(input);
  const checked = checkpoint(v);
  if (v.checksum !== checked.checksum) {
    throw new Error("Ace Pick-A-Part checkpoint checksum changed");
  }
  return checked;
}

function fromWire(raw: string): AcepickapartCursor {
  if (new TextEncoder().encode(raw).length > ACEPICKAPART_MAX_CURSOR_BYTES) {
    throw new Error("Ace Pick-A-Part wire checkpoint exceeds 4 MiB");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(
      `Ace Pick-A-Part wire checkpoint is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return parse(parsed);
}

function serialize(cursor: AcepickapartCursor): string {
  const checked = parse(cursor);
  const raw = JSON.stringify(checked);
  if (new TextEncoder().encode(raw).length > ACEPICKAPART_MAX_CURSOR_BYTES) {
    throw new Error("Ace Pick-A-Part serialized checkpoint exceeds 4 MiB");
  }
  return raw;
}

function initial(): AcepickapartMakesCursor {
  return checkpoint({
    source: "acepickapart",
    version: 1,
    scope,
    phase: "makes",
  }) as AcepickapartMakesCursor;
}

function complete(): AcepickapartCompleteCursor {
  return checkpoint({
    source: "acepickapart",
    version: 1,
    scope,
    phase: "complete",
  }) as AcepickapartCompleteCursor;
}

export const AcepickapartCursor = {
  scope,
  initial,
  complete,
  checkpoint,
  parse,
  fromWire,
  serialize,
} as const;
