import { RuntimeContext } from "alchemy";
import { partsGaloreEnrollment, PartsGaloreDemand } from "./partsgalore/day.ts";
import { ordinaryPartsGalore } from "./partsgalore/ordinary.ts";
import { storeUrgiisChunk } from "./urgiis/chunk.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import * as Cloudflare from "alchemy/Cloudflare";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ordinaryOwner, ordinaryUrgiisDocument, recoverUrgiisDocument } from "./urgiis/ordinary.ts";
import { urgiisReceiptTenant } from "./urgiis/route.ts";
import { receiveObservedAttempt } from "./native-archive/passive.ts";
import { privateObservations } from "./native-archive/observation.ts";
import { NativeAttempt, nativePath } from "./native-archive/contract.ts";
import { nativeAuthority } from "./native-archive/authority.ts";
import { nativeBucket } from "./native-archive/bucket.ts";
import { receiveNativeAttempt } from "./native-archive/ingress.ts";
import { storedObservation } from "./bristol/journal.ts";
import { ordinaryDocument } from "./bristol/ordinary-document.ts";
import { BristolDemand } from "./bristol/pairing.ts";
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

const acquirePartsGalore = Config.Boolean("PARTSGALORE_NATIVE_ACQUISITION").pipe(
  Config.withDefault(false),
);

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
        PARTSGALORE_NATIVE_ACQUISITION: String(yield* acquirePartsGalore),
        [keyName("vercel")]: yield* keyFor("vercel").pipe(Effect.orDie),
        [keyName("cloudflare")]: yield* keyFor("cloudflare").pipe(Effect.orDie),
      },
    };
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const receipts = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    if (yield* acquirePartsGalore)
      yield* Cloudflare.Workers.cron("15,45 7-23 * * *", () =>
        Effect.gen(function* () {
          const day = new Date().toISOString().slice(0, 10);
          const enrollment = yield* partsGaloreEnrollment(day);

          if (enrollment) {
            const response = yield* ordinaryPartsGalore(
              { day, runId: enrollment.runId },
              nativeBucket(receipts),
            );

            yield* Effect.logInfo("Parts Galore shared acquisition", {
              day,
              status: response.status,
            });
          }
        }).pipe(
          Effect.provide(database),
          Effect.provide(RuntimeContext.phantom),
          Effect.catchCause(() => Effect.logWarning("Parts Galore shared acquisition held.")),
        ),
      ).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive));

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
        const published = path === "/v1/vercel/urgiis/published" && !target.search;
        const chunk = published || (path === "/v1/vercel/urgiis/chunk" && !target.search);
        const recover = path === "/v1/vercel/urgiis/recover" && !target.search;
        const urg = recover || (path === "/v1/vercel/urgiis/ordinary" && !target.search);
        const partsgalore = path === "/v1/vercel/partsgalore/ordinary" && !target.search;
        const ordinary = path === "/v1/vercel/bristol/document";
        const fallback = path === "/v1/vercel/bristol/fallback-admit";

        if (
          !chunk &&
          !urg &&
          !ordinary &&
          !partsgalore &&
          !fallback &&
          Option.isNone(route) &&
          Option.isNone(native)
        )
          return empty(404);

        if (request.method !== "POST") return empty(405);

        const [, , stack, command] = Option.getOrElse(
          route,
          () => ["", "v1", "vercel", "document"] as const,
        );

        const key = yield* keyFor(stack).pipe(Effect.orDie);

        if (
          !timingSafeEqual(
            digest(request.headers.authorization ?? ""),
            digest(`Bearer ${Redacted.value(key)}`),
          )
        )
          return empty(401);

        if (chunk) return yield* storeUrgiisChunk(request, nativeBucket(receipts), published);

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

        const body = request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(16)),
        );

        if (partsgalore) {
          const demand = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PartsGaloreDemand, strict)),
            Effect.option,
          );

          if (Option.isNone(demand)) return empty(400);

          return yield* ordinaryPartsGalore(demand.value, nativeBucket(receipts)).pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

        if (urg) {
          return yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(NativeAttempt, strict)),
            Effect.flatMap((input) =>
              recover
                ? recoverUrgiisDocument(input, nativeBucket(receipts))
                : ordinaryUrgiisDocument(
                    input,
                    nativeBucket(receipts),
                    request.headers["x-urgiis-session"] ?? null,
                  ),
            ),
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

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

          const a = attempt.value;

          const ownerDay =
            a.source === "urgiis" ? new Date().toISOString().slice(0, 10) : undefined;

          if (ownerDay) {
            if (stack !== "vercel" || !("native" in a)) return empty(409);

            const site = urgiisReceiptTenant({
              source: "urgiis",
              ...a.destination,
              url: a.destination.url.href,
            });

            if (
              !site ||
              !(yield* ordinaryOwner(
                nativeBucket(receipts),
                ownerDay,
                a.native.runId,
                site.yard.code,
                stack,
              ).pipe(Effect.catch(() => Effect.succeed(false))))
            )
              return empty(409);
          }

          return yield* admit(stack, attempt.value, undefined, ownerDay).pipe(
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
