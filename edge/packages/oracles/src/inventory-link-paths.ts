import { DirectoryCapture } from "@junkyard-index/inventory/directory-catalog";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

export const inventoryLinkPaths = (file: string) =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: () => Bun.file(file).text(),
      catch: () =>
        new CaptureFailed({ message: "Could not read the private yard directory capture." }),
    });

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DirectoryCapture))(
      text,
    ).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "Invalid yard directory capture. Verify the capture schema before extracting inventory links.",
          }),
      ),
    );

    const active = capture.yards.filter(
      (yard) => yard.source === "pyp" && yard.departedAt === null,
    );

    return yield* Effect.forEach(active, (yard) =>
      Effect.gen(function* () {
        const url = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(yard.inventoryUrl).pipe(
          Effect.mapError(
            () =>
              new CaptureFailed({
                message: `Missing inventory URL for Pick Your Part yard ${yard.code}.`,
              }),
          ),
        );

        const slug = /^\/inventory\/([^/]+)(?:\/|$)/u.exec(url.pathname)?.[1];

        if (!slug?.endsWith("-" + yard.code))
          return yield* new CaptureFailed({
            message: `Inventory URL for Pick Your Part yard ${yard.code} has a different path or suffix. Verify the raw capture.`,
          });

        // Only the single legacy path is requested on the project origin.
        return "/inventory/" + slug;
      }),
    );
  });
