import { createHash, timingSafeEqual } from "node:crypto";
import * as Cloudflare from "alchemy/Cloudflare";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { admit, finish } from "./crawl-budget/authority.ts";
import { Admission, Completion, Stack } from "./crawl-budget/protocol.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class CrawlBudget extends Cloudflare.Worker<CrawlBudget, {}>()("CrawlBudget") {}

const keyName = (stack: Stack) => `CRAWL_BUDGET_${stack.toUpperCase()}_KEY`;

const keyFor = (stack: Stack) =>
  Config.Redacted(keyName(stack)).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
      ),
    ),
  );

const digest = (text: string) => createHash("sha256").update(text).digest();
const strict = { onExcessProperty: "error" } as const;

const commands = Schema.Tuple([
  Schema.Literal(""),
  Schema.Literal("v1"),
  Stack,
  Schema.Literals(["admit", "finish"]),
]);

const privateHeaders = { "cache-control": "private, no-store" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers: privateHeaders });

export default CrawlBudget.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      workersDev: true,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      placement: { region: yield* Config.NonEmptyString("CLOUD_PLACEMENT_REGION") },
      env: {
        [keyName("vercel")]: yield* keyFor("vercel").pipe(Effect.orDie),
        [keyName("cloudflare")]: yield* keyFor("cloudflare").pipe(Effect.orDie),
      },
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        const route = Schema.decodeUnknownOption(commands)(
          new URL(request.originalUrl).pathname.split("/"),
        );

        if (Option.isNone(route)) return empty(404);

        if (request.method !== "POST") return empty(405);
        const [, , stack, command] = route.value;
        const key = yield* keyFor(stack).pipe(Effect.orDie);

        if (
          !timingSafeEqual(
            digest(request.headers.authorization ?? ""),
            digest(`Bearer ${Redacted.value(key)}`),
          )
        )
          return empty(401);

        const body = request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(16)),
        );

        if (command === "admit") {
          const attempt = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Admission, strict)),
            Effect.option,
          );

          if (Option.isNone(attempt)) return empty(400);

          return yield* admit(stack, attempt.value).pipe(
            Effect.provide(database),
            Effect.flatMap((result) =>
              HttpServerResponse.json(result, { headers: privateHeaders }),
            ),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

        const receipt = yield* body.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Completion, strict)),
          Effect.option,
        );

        if (Option.isNone(receipt)) return empty(400);

        return yield* finish(stack, receipt.value).pipe(
          Effect.provide(database),
          Effect.map((accepted) => empty(accepted ? 204 : 409)),
          Effect.catch(() => Effect.succeed(empty(503))),
        );
      }),
    };
  }),
);
