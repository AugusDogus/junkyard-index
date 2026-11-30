import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const Grant = Schema.Struct({
  apiKey: Schema.NonEmptyString,
  tier: Schema.Literal("free"),
  hiddenSources: Schema.Array(IngestionSource),
});

const failure = (message: string) => new CaptureFailed({ message });

await Effect.runPromise(
  Effect.gen(function* () {
    const output = process.argv[2];

    if (!output) return yield* failure("Pass a new private filename for the grant restrictions.");

    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch("https://junkyardindex.com/api/search-key", { signal, redirect: "error" }),
      catch: () => failure("Could not read the production visitor grant."),
    });

    if (!response.ok)
      return yield* failure(`Production visitor grant returned HTTP ${response.status}.`);

    const body = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => failure("Visitor grant response was interrupted."),
    });

    const grant = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Grant))(body).pipe(
      Effect.mapError(() => failure("Production visitor grant differs from the expected schema.")),
    );

    const decoded = Buffer.from(grant.apiKey, "base64").toString("utf8");

    if (!/^[a-f0-9]{64}/u.test(decoded))
      return yield* failure("Production returned a grant without signed restrictions.");
    const params = new URLSearchParams(decoded.slice(64));
    const required = grant.hiddenSources.map((source) => `NOT source:"${source}"`).join(" AND ");

    if ((params.get("filters") ?? "") !== required)
      return yield* failure(
        "The visitor grant's filter differs from the returned hidden-source list.",
      );
    yield* publishCapture(
      output,
      JSON.stringify({
        at: new Date().toISOString(),
        tier: grant.tier,
        hiddenSources: grant.hiddenSources,
        page: params.get("page"),
        hitsPerPage: params.get("hitsPerPage"),
        offset: params.get("offset"),
        length: params.get("length"),
      }),
    );
  }),
);
