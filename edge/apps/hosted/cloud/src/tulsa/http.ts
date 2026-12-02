import { ByteSize, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { admitTulsaPair, admitTulsaFallback } from "../crawl-budget/authority.ts";
import { Admission, Stack } from "../crawl-budget/protocol.ts";
import { registerTulsaDemand, TulsaDemand } from "./pairing.ts";
import { finishTulsaSlot, TulsaSlotResult } from "./receipts.ts";

import type { NativeArchive } from "../native-archive/body.ts";
import { tulsaDocument } from "./document.ts";

const runId = Schema.String.check(Schema.isUUID(4));

const Claim = Schema.Struct({
  day: TulsaDemand.fields.day,
  ordinal: TulsaDemand.fields.ordinal,
  workerStart: Schema.Natural,
  attempt: Admission,
});

const Reserved = Schema.Struct({ day: TulsaDemand.fields.day, runId, attempt: Admission });
const ordinary = Schema.Struct({ demand: TulsaDemand, runId });
const worker = Schema.Struct({ demand: TulsaDemand, startedAt: Schema.Natural });
const strict = { onExcessProperty: "error" } as const;
const headers = { "cache-control": "private, no-store" };

export const TulsaRoute = Schema.Tuple([
  Schema.Literal(""),
  Schema.Literal("v1"),
  Stack,
  Schema.Literal("tulsa"),
  Schema.Literals(["demand", "document", "claim", "finish", "fallback-admit"]),
]).check(
  Schema.makeFilter(
    ([, , stack, , cmd]) =>
      cmd === "demand" ||
      (cmd === "document" && stack === "vercel") ||
      (stack === "vercel" ? cmd === "fallback-admit" : cmd === "claim" || cmd === "finish"),
  ),
);

export function tulsaBudgetRequest<E, F>(
  route: typeof TulsaRoute.Type,
  archive: NativeArchive<E>,
  start: (day: string, runId: string) => Effect.Effect<void, F>,
) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    const body = request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(16)),
    );

    const parse = <S extends Schema.Top>(s: S) =>
      body.pipe(Effect.flatMap(Schema.decodeUnknownEffect(s, strict)), Effect.option);

    const bad = HttpServerResponse.empty({ status: 400, headers });
    const [, , stack, , command] = route;

    switch (command) {
      case "document": {
        const origin = {
          send: (url: string, init: RequestInit) => fetch(url, init),
          mono: () => performance.now(),
          wall: () => Date.now(),
        };

        const v = yield* parse(ordinary);

        if (Option.isNone(v)) return bad;
        const { demand, runId } = v.value;
        const result = yield* tulsaDocument(demand, { side: "vercel", runId }, archive, origin);

        if (demand.ordinal === 0 && result.status === 202) yield* start(demand.day, runId);

        return result;
      }

      case "claim": {
        const v = yield* parse(Claim);

        if (Option.isNone(v)) return bad;
        const { day, ordinal, workerStart, attempt } = v.value;

        return yield* HttpServerResponse.json(
          yield* admitTulsaPair(attempt, { day, ordinal, workerStart }),
          { headers },
        );
      }

      case "fallback-admit": {
        const v = yield* parse(Reserved);

        if (Option.isNone(v)) return bad;

        return yield* HttpServerResponse.json(
          yield* admitTulsaFallback(v.value.attempt, v.value.day, v.value.runId),
          { headers },
        );
      }

      case "finish": {
        const v = yield* parse(TulsaSlotResult);

        if (Option.isNone(v)) return bad;

        return HttpServerResponse.empty({
          status: (yield* finishTulsaSlot(v.value)) ? 204 : 409,
          headers,
        });
      }

      case "demand": {
        if (stack === "vercel") {
          const v = yield* parse(ordinary);

          if (Option.isNone(v)) return bad;

          return yield* HttpServerResponse.json(
            yield* registerTulsaDemand(v.value.demand, { side: "vercel", runId: v.value.runId }),
            { headers },
          );
        }

        const v = yield* parse(worker);

        if (Option.isNone(v)) return bad;

        return yield* HttpServerResponse.json(
          yield* registerTulsaDemand(v.value.demand, {
            side: "cloudflare",
            startedAt: v.value.startedAt,
          }),
          { headers },
        );
      }
    }
  });
}
