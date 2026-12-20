import { createHash } from "node:crypto";
import { z } from "zod";
import { PicknpullsaRecordSchema } from "./picknpullsa-parser";
import {
  PICKNPULLSA_PAGE_SIZE,
  PICKNPULLSA_YARD,
} from "./picknpullsa-yard-metadata";

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const PICKNPULLSA_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const PICKNPULLSA_MAX_RECORDS = 15_000;
export const PICKNPULLSA_MAX_PAGES = 600;

const scopeValue = hash([PICKNPULLSA_YARD, "picknpullsa-inventory-table-v1"]);

const base = {
  source: z.literal("picknpullsa"),
  version: z.literal(1),
};

const catalogSchema = z
  .object({
    ...base,
    scope: z.literal(scopeValue),
    checksum: z.string(),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(PICKNPULLSA_MAX_PAGES),
    expectedTotalPages: z
      .number()
      .int()
      .min(1)
      .max(PICKNPULLSA_MAX_PAGES)
      .nullable(),
    records: z.array(PicknpullsaRecordSchema).max(PICKNPULLSA_MAX_RECORDS),
  })
  .strict();

export type PicknpullsaProgress = z.infer<typeof catalogSchema>;

export const PicknpullsaCursorSchema = z
  .union([
    z.object({ ...base, phase: z.literal("complete") }).strict(),
    catalogSchema,
  ])
  .superRefine((state, context) => {
    if (state.phase === "complete") return;
    try {
      if (
        Buffer.byteLength(JSON.stringify(state)) >
          PICKNPULLSA_MAX_CURSOR_BYTES ||
        state.checksum !== hash({ ...state, checksum: null })
      ) {
        throw new Error(
          "Pick-N-Pull San Antonio cursor size or checksum changed",
        );
      }
      if (state.nextPage === 1) {
        if (state.expectedTotalPages !== null || state.records.length !== 0) {
          throw new Error(
            "Pick-N-Pull San Antonio initial cursor must have empty records and null expectedTotalPages",
          );
        }
      } else {
        if (state.expectedTotalPages === null) {
          throw new Error(
            "Pick-N-Pull San Antonio resumed cursor is missing expectedTotalPages",
          );
        }
        const expectedPrefix = (state.nextPage - 1) * PICKNPULLSA_PAGE_SIZE;
        if (state.records.length !== expectedPrefix) {
          throw new Error(
            `Pick-N-Pull San Antonio cursor has ${state.records.length} records before page ${state.nextPage}; expected ${expectedPrefix}`,
          );
        }
        if (state.nextPage > state.expectedTotalPages) {
          throw new Error(
            `Pick-N-Pull San Antonio cursor nextPage ${state.nextPage} exceeds expectedTotalPages ${state.expectedTotalPages}`,
          );
        }
      }
    } catch (cause) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          cause instanceof Error
            ? cause.message
            : "Invalid Pick-N-Pull San Antonio cursor",
      });
    }
  });

export type PicknpullsaCursor = z.infer<typeof PicknpullsaCursorSchema>;

function checkpoint(value: unknown): PicknpullsaProgress {
  const state = catalogSchema.parse(value);
  const checked = PicknpullsaCursorSchema.parse({
    ...state,
    checksum: hash({ ...state, checksum: null }),
  });
  if (checked.phase === "complete") {
    throw new Error("Expected Pick-N-Pull San Antonio resumable checkpoint");
  }
  return checked;
}

export const PicknpullsaCursor = {
  initial: checkpoint({
    source: "picknpullsa",
    version: 1,
    scope: scopeValue,
    checksum: "",
    phase: "catalog",
    nextPage: 1,
    expectedTotalPages: null,
    records: [],
  }),
  complete: {
    source: "picknpullsa",
    version: 1,
    phase: "complete",
  } as const satisfies PicknpullsaCursor,
  checkpoint,
  serialize(value: PicknpullsaCursor) {
    return JSON.stringify(PicknpullsaCursorSchema.parse(value));
  },
  parse(raw: string) {
    if (Buffer.byteLength(raw) > PICKNPULLSA_MAX_CURSOR_BYTES) {
      throw new Error(
        "Pick-N-Pull San Antonio cursor exceeds 4 MiB; retain the previous checkpoint",
      );
    }
    const value: unknown = JSON.parse(raw);
    return PicknpullsaCursorSchema.parse(value);
  },
} as const;
