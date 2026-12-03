import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";

export class InvalidMultiYardCensus extends Schema.TaggedError<InvalidMultiYardCensus>()(
  "InvalidMultiYardCensus",
  { message: Schema.String },
) {}

export type ReadMultiYardDocument = (
  url: string,
  yard?: string,
) => Effect.Effect<string, InvalidMultiYardCensus>;

export const hashBytes = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export const hashJson = <A>(value: A) => hashBytes(JSON.stringify(value));

export const parseDocument = <A>(parse: () => A) =>
  Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidMultiYardCensus({
        message: cause instanceof Error ? cause.message : "Invalid native provider document.",
      }),
  });
