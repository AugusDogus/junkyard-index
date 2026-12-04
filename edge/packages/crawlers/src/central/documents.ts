import { Effect, Schema } from "effect";
import { parseCentralDirectory, parseCentralRoot } from "./directory.ts";
import { parseCentralModel } from "./model.ts";
import { CENTRAL_MAKES, CENTRAL_ORIGIN } from "./paths.ts";
import type { CentralControl } from "./records.ts";

export class InvalidCentralDocument extends Schema.TaggedError<InvalidCentralDocument>()(
  "InvalidCentralDocument",
  { url: Schema.String, message: Schema.String },
) {}

function read<A>(url: string, parse: () => A) {
  return Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidCentralDocument({
        url,
        message:
          cause instanceof Error ? cause.message : "Unable to parse Central inventory document",
      }),
  });
}

export const readCentralRoot = (raw: string) =>
  read(CENTRAL_ORIGIN + "/", () => parseCentralRoot(raw));

export const readCentralMakes = (raw: string) =>
  read(CENTRAL_MAKES, () => parseCentralDirectory(raw, "makes"));

export const readCentralModels = (raw: string, make: CentralControl) =>
  read(CENTRAL_ORIGIN + make.path, () => parseCentralDirectory(raw, "models", make));

export const readCentralModel = (raw: string, make: CentralControl, model: CentralControl) =>
  read(CENTRAL_ORIGIN + model.path, () => parseCentralModel(raw, make, model));
