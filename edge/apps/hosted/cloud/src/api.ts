import { createHash, timingSafeEqual } from "node:crypto";
import * as Cloudflare from "alchemy/Cloudflare";
import { search, SearchSpec } from "@junkyard-index/search";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { requestDatabase } from "./infrastructure/database.ts";

export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

const name = "PARALLEL_ORACLE_KEY";

const key = Config.Redacted(name).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(
      Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
    ),
  ),
);

const digest = (text: string) => createHash("sha256").update(text).digest();

const queryReady = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1::integer AS ready`;
  yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ ready: Schema.Literal(1) })]))(
    rows,
  );

  return HttpServerResponse.empty({ status: 204 });
});

const querySearch = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const spec = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
    Effect.flatMap((input) =>
      Schema.decodeUnknownEffect(SearchSpec)(input, { onExcessProperty: "error" }),
    ),
    Effect.option,
  );

  if (Option.isNone(spec)) return HttpServerResponse.empty({ status: 400 });
  const result = yield* search(spec.value);

  return yield* HttpServerResponse.json(result, {
    headers: { "cache-control": "private, no-store" },
  });
});

export default Api.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      workersDev: true,
      env: { [name]: yield* key.pipe(Effect.orDie) },
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    return {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;

        const path = new URL(req.originalUrl).pathname;
        const ready = req.method === "GET" && path === "/internal/ready";
        const searching = req.method === "POST" && path === "/internal/search";

        if (!ready && !searching) return HttpServerResponse.empty({ status: 404 });
        const expected = yield* key.pipe(Effect.orDie);

        if (
          !timingSafeEqual(
            digest(req.headers.authorization ?? ""),
            digest(`Bearer ${Redacted.value(expected)}`),
          )
        )
          return HttpServerResponse.empty({ status: 401 });

        return yield* (ready ? queryReady : querySearch).pipe(
          Effect.provide(database),
          Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
        );
      }),
    };
  }),
);
