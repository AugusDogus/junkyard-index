import { recoverPartsGalore } from "./partsgalore/reader.ts";
import { PartsGaloreDemand } from "./partsgalore/day.ts";
import { ArmyAcquisitionDemand } from "./single-catalog/army-document.ts";
import { ordinaryArmyDocument, recoverArmyDocument } from "./single-catalog/army-acquisition.ts";
import { storeUrgiisChunk } from "./urgiis/chunk.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import * as Cloudflare from "alchemy/Cloudflare";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ordinaryOwner, ordinaryUrgiisDocument, recoverUrgiisDocument } from "./urgiis/ordinary.ts";
import { urgiisReceiptTenant } from "./urgiis/route.ts";
import { receiveLargeCard } from "./native-archive/hollander-large.ts";
import { receiveObservedAttempt } from "./native-archive/passive.ts";
import { privateObservations } from "./native-archive/observation.ts";
import { NativeAttempt, nativePath } from "./native-archive/contract.ts";
import { nativeAuthority } from "./native-archive/authority.ts";
import { largeCardBucket, nativeBucket } from "./native-archive/bucket.ts";
import { receiveNativeAttempt } from "./native-archive/ingress.ts";
import { storedObservation } from "./bristol/journal.ts";
import { ordinaryDocument } from "./bristol/ordinary-document.ts";
import { BristolDemand } from "./bristol/pairing.ts";
import { crawlReceipts } from "./infrastructure/crawl-receipts.ts";
import { admit, admitBristolFallback, admitPyp, finish } from "./crawl-budget/authority.ts";
import { PypAdmission } from "./crawl-budget/pyp-protocol.ts";
import { Admission, Completion, Stack } from "./crawl-budget/protocol.ts";
import { requestDatabase } from "./infrastructure/database.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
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
      ...(yield* workerArtifact("CRAWL_BUDGET", "crawl-budget-worker.js", [
        "crawl-budget-worker.js.map",
      ])),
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
        const published = path === "/v1/vercel/urgiis/published" && !target.search;
        const chunk = published || (path === "/v1/vercel/urgiis/chunk" && !target.search);
        const recover = path === "/v1/vercel/urgiis/recover" && !target.search;
        const urg = recover || (path === "/v1/vercel/urgiis/ordinary" && !target.search);

        const partsGalore =
          path === "/v1/vercel/partsgalore/recover" && target.href === target.origin + path;

        const armyRecover = path === "/v1/vercel/army/recover";

        const army =
          (armyRecover || path === "/v1/vercel/army/ordinary") &&
          target.href === target.origin + path;

        const ordinary = path === "/v1/vercel/bristol/document";
        const fallback = path === "/v1/vercel/bristol/fallback-admit";
        const pyp = path === "/v1/vercel/pyp/admit" && target.href === target.origin + path;

        if (
          !chunk &&
          !urg &&
          !ordinary &&
          !army &&
          !partsGalore &&
          !fallback &&
          !pyp &&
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

          if (source === "partsgalore") return empty(404);

          if (operation === "large-card")
            return yield* receiveLargeCard(request, id, largeCardBucket(receipts));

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

        if (partsGalore) {
          const demand = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PartsGaloreDemand, strict)),
            Effect.option,
          );

          if (Option.isNone(demand)) return empty(400);

          return yield* recoverPartsGalore(demand.value, nativeBucket(receipts)).pipe(
            Effect.provide(database),
            Effect.catch(() => Effect.succeed(empty(503))),
          );
        }

        if (army) {
          const demand = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ArmyAcquisitionDemand, strict)),
            Effect.option,
          );

          if (Option.isNone(demand)) return empty(400);
          const archive = nativeBucket(receipts);

          return yield* (
            armyRecover
              ? recoverArmyDocument(demand.value, archive)
              : ordinaryArmyDocument(demand.value, archive)
          ).pipe(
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

        if (pyp) {
          const attempt = yield* body.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PypAdmission, strict)),
            Effect.option,
          );

          if (Option.isNone(attempt)) return empty(400);

          return yield* admitPyp(attempt.value).pipe(
            Effect.provide(database),
            Effect.flatMap((result) =>
              HttpServerResponse.json(result, { headers: privateHeaders }),
            ),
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
          const host = a.destination.url.hostname.replace(/\.$/, "").replace(/^www\./, "");

          if (a.source === "army" || host === "armysauto.com") return empty(409);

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
