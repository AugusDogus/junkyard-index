import { createHash, timingSafeEqual } from "node:crypto";
import * as Cloudflare from "alchemy/Cloudflare";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { TulsaDaily } from "./infrastructure/tulsa-daily.ts";
import { receiveObservedAttempt } from "./native-archive/passive.ts";
import { privateObservations } from "./native-archive/observation.ts";
import { nativePath } from "./native-archive/contract.ts";
import { nativeAuthority } from "./native-archive/authority.ts";
import { nativeBucket } from "./native-archive/bucket.ts";
import { receiveNativeAttempt } from "./native-archive/ingress.ts";
import { storedObservation } from "./bristol/journal.ts";
import { ordinaryDocument } from "./bristol/ordinary-document.ts";
import { BristolDemand } from "./bristol/pairing.ts";
import { TulsaRoute, tulsaBudgetRequest } from "./tulsa/http.ts";
import { crawlReceipts } from "./infrastructure/crawl-receipts.ts";
import { admit, admitBristolFallback, finish } from "./crawl-budget/authority.ts";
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

const Fallback = Schema.Struct({
  day: BristolDemand.fields.day,
  runId: BristolDemand.fields.runId,
  attempt: Admission,
});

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
    const tulsaDaily = yield* TulsaDaily;

    // Cloudflare createBatch skips an existing deterministic instance id on a repeated ordinary poll.
    const startTulsa = (day: string, runId: string) =>
      tulsaDaily.createBatch([{ id: "tulsa-" + day, params: { day, runId } }]).pipe(Effect.asVoid);

    const receipts = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        const target = new URL(request.originalUrl);
        const path = target.pathname;

        const native =
          target.href === target.origin + path
            ? Schema.decodeUnknownOption(nativePath)(path.split("/"))
            : Option.none();

        const route = Schema.decodeUnknownOption(commands)(path.split("/"));
        const ordinary = path === "/v1/vercel/bristol/document";
        const fallback = path === "/v1/vercel/bristol/fallback-admit";

        const tulsa =
          target.href === target.origin + path
            ? Schema.decodeUnknownOption(TulsaRoute)(path.split("/"))
            : Option.none();

        if (
          !ordinary &&
          !fallback &&
          Option.isNone(route) &&
          Option.isNone(native) &&
          Option.isNone(tulsa)
        )
          return empty(404);

        if (request.method !== "POST") return empty(405);

        const [, , stack, command] = Option.getOrElse(
          route,
          () => ["", "v1", "vercel", "document"] as const,
        );

        const key = yield* keyFor(Option.isSome(tulsa) ? tulsa.value[2] : stack).pipe(Effect.orDie);

        if (
          !timingSafeEqual(
            digest(request.headers.authorization ?? ""),
            digest(`Bearer ${Redacted.value(key)}`),
          )
        )
          return empty(401);

        if (Option.isSome(native)) {
          const [, , , source, , id, operation] = native.value;

          if (operation === "observed")
            return yield* Effect.flatMap(privateObservations, (store) =>
              receiveObservedAttempt(request, source, id, store, nativeBucket(receipts)),
            ).pipe(
              Effect.provide(database),
              Effect.catch(() => Effect.succeed(empty(503))),
            );

          return yield* Effect.flatMap(nativeAuthority, (authority) =>
            receiveNativeAttempt(request, source, id, authority, nativeBucket(receipts)),
          ).pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

        if (Option.isSome(tulsa))
          return yield* tulsaBudgetRequest(tulsa.value, nativeBucket(receipts), startTulsa).pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(empty(503))),
          );

        const body = request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(16)),
        );

        if (fallback) {
          const receipt = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Fallback, strict)),
            Effect.option,
          );

          if (Option.isNone(receipt)) return empty(400);
          const { attempt, day, runId } = receipt.value;

          return yield* admitBristolFallback(attempt, day, runId).pipe(
            Effect.provide(database),
            Effect.flatMap((result) =>
              HttpServerResponse.json(result, { headers: privateHeaders }),
            ),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

        if (command === "document") {
          const demand = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(BristolDemand, strict)),
            Effect.option,
          );

          if (Option.isNone(demand)) return empty(400);

          return yield* ordinaryDocument(demand.value, (key, ordinal, url, id) =>
            storedObservation(receipts, key, ordinal, url)(id),
          ).pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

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
