import { Schema } from "effect";

export class PrattError extends Schema.TaggedError<PrattError>()("PrattError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

export type PrattResult<A> = { ok: true; value: A } | { ok: false; error: PrattError };

export const PrattResult = {
  error(operation: string, detail: string) {
    return new PrattError({
      operation,
      message: "Pratt " + operation + ": " + detail,
    });
  },
  boundary<A>(operation: string, run: () => A): PrattResult<A> {
    try {
      return { ok: true, value: run() };
    } catch (cause) {
      return {
        ok: false,
        error: PrattResult.error(
          operation,
          cause instanceof Error ? cause.message : "Invalid native evidence.",
        ),
      };
    }
  },
} as const;
