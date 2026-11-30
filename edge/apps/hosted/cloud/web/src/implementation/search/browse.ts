import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Effect, Schema } from "effect";

const Browse = Schema.Struct({
  regions: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      href: Schema.String.check(Schema.isPattern(/^\/junkyards\/[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
    }),
  ),
  makes: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      href: Schema.String.check(Schema.isPattern(/^\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
    }),
  ),
});

export type SearchBrowse = typeof Browse.Type;

const browseFetch = createIsomorphicFn()
  .server(() => getGlobalStartContext()?.apiFetch)
  .client(() => globalThis.fetch);

export function loadBrowse(signal: AbortSignal): Promise<SearchBrowse | null> {
  const read = Effect.gen(function* () {
    const apiFetch = browseFetch();

    if (!apiFetch) return yield* Effect.fail("missing browse request context");

    const response = yield* Effect.tryPromise({
      try: () => apiFetch("/api/dashboard/search-browse", { signal, redirect: "manual" }),
      catch: () => "browse request failed",
    });

    if (!response.ok) return yield* Effect.fail("browse returned HTTP " + response.status);

    const body = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => "browse body read failed",
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Browse))(body).pipe(
      Effect.mapError(() => "invalid browse snapshot"),
    );
  });

  return Effect.runPromise(
    read.pipe(
      Effect.catch((reason) =>
        Effect.logWarning(
          "Search rendered without state and make links. Check the dashboard browse API and its inventory snapshot.",
          { reason },
        ).pipe(Effect.as(null)),
      ),
    ),
  );
}
