import { createHash } from "node:crypto";
import { z } from "zod";
import { WellerRecordSchema } from "./weller-parser";
import { WELLER_PAGE_SIZE, WELLER_YARD } from "./weller-yard-metadata";

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const WELLER_MAX_CURSOR_BYTES = 2 * 1024 * 1024;
export const WELLER_MAX_RECORDS = 10_000;

const scopeValue = hash([WELLER_YARD, "weller-admin-ajax-catalog-v1"]);

const base = {
  source: z.literal("weller"),
  version: z.literal(1),
};

const catalogSchema = z
  .object({
    ...base,
    scope: z.literal(scopeValue),
    checksum: z.string(),
    phase: z.literal("catalog"),
    nextPage: z.number().int().min(1).max(1_000),
    expectedTotal: z.number().int().min(1).max(WELLER_MAX_RECORDS).nullable(),
    records: z.array(WellerRecordSchema).max(WELLER_MAX_RECORDS),
  })
  .strict();

export type WellerProgress = z.infer<typeof catalogSchema>;

export const WellerCursorSchema = z
  .union([
    z.object({ ...base, phase: z.literal("complete") }).strict(),
    catalogSchema,
  ])
  .superRefine((state, context) => {
    if (state.phase === "complete") return;
    try {
      if (
        Buffer.byteLength(JSON.stringify(state)) > WELLER_MAX_CURSOR_BYTES ||
        state.checksum !== hash({ ...state, checksum: null })
      ) {
        throw new Error("Weller Self Serve cursor size or checksum changed");
      }
      if (state.nextPage === 1) {
        if (state.expectedTotal !== null || state.records.length !== 0) {
          throw new Error(
            "Weller Self Serve initial cursor must have empty records and null expectedTotal",
          );
        }
      } else {
        if (state.expectedTotal === null) {
          throw new Error(
            "Weller Self Serve resumed cursor is missing expectedTotal",
          );
        }
        const expectedPrefix = (state.nextPage - 1) * WELLER_PAGE_SIZE;
        if (state.records.length !== expectedPrefix) {
          throw new Error(
            `Weller Self Serve cursor has ${state.records.length} records before page ${state.nextPage}; expected ${expectedPrefix}`,
          );
        }
        const lastPage = Math.ceil(state.expectedTotal / WELLER_PAGE_SIZE);
        if (state.nextPage > lastPage) {
          throw new Error(
            `Weller Self Serve cursor nextPage ${state.nextPage} exceeds lastPage ${lastPage}`,
          );
        }
      }
    } catch (cause) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          cause instanceof Error
            ? cause.message
            : "Invalid Weller Self Serve cursor",
      });
    }
  });

export type WellerCursor = z.infer<typeof WellerCursorSchema>;

function checkpoint(value: unknown): WellerProgress {
  const state = catalogSchema.parse(value);
  const checked = WellerCursorSchema.parse({
    ...state,
    checksum: hash({ ...state, checksum: null }),
  });
  if (checked.phase === "complete") {
    throw new Error("Expected Weller Self Serve resumable checkpoint");
  }
  return checked;
}

export const WellerCursor = {
  initial: checkpoint({
    source: "weller",
    version: 1,
    scope: scopeValue,
    checksum: "",
    phase: "catalog",
    nextPage: 1,
    expectedTotal: null,
    records: [],
  }),
  complete: {
    source: "weller",
    version: 1,
    phase: "complete",
  } as const satisfies WellerCursor,
  checkpoint,
  serialize(value: WellerCursor) {
    return JSON.stringify(WellerCursorSchema.parse(value));
  },
  parse(raw: string) {
    if (Buffer.byteLength(raw) > WELLER_MAX_CURSOR_BYTES) {
      throw new Error(
        "Weller Self Serve cursor exceeds 2 MiB; retain the previous checkpoint",
      );
    }
    const value: unknown = JSON.parse(raw);
    return WellerCursorSchema.parse(value);
  },
} as const;
