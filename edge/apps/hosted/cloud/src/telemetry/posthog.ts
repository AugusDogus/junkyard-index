import { BuyerEvent } from "@junkyard-index/marketing/buyer-events";
import { Experiments } from "@junkyard-index/marketing/experiments";
import { ByteSize, Config, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { PostHogSettings } from "./posthog-settings.ts";

const DocumentId = Schema.Struct({ documentId: Schema.String.check(Schema.isUUID(4)) });

const receipt = Schema.Union(
  BuyerEvent.members.map((event) => Schema.Struct({ ...DocumentId.fields, ...event.fields })),
);

class CaptureFailed extends Schema.TaggedError<CaptureFailed>()("PostHogCaptureFailed", {}) {}

export const buyerTelemetryResponse = Effect.gen(function* () {
  const raw = yield* Config.String("JUNKYARD_BUYER_POSTHOG").pipe(Config.option);

  if (Option.isNone(raw)) return HttpServerResponse.empty({ status: 404 });

  const settings = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PostHogSettings))(
    raw.value,
  );

  const req = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(req.originalUrl);

  if (req.method !== "POST")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });

  if (
    req.headers.origin !== url.origin ||
    url.search ||
    req.headers["content-type"] !== "application/json"
  )
    return HttpServerResponse.empty({ status: 403 });

  if (
    settings.environment === "production" &&
    (url.protocol !== "https:" ||
      !["junkyardindex.com", "www.junkyardindex.com"].includes(url.host))
  )
    return HttpServerResponse.empty({ status: 403 });

  if (
    req.headers.authorization ||
    req.headers.dnt === "1" ||
    req.headers["sec-gpc"] === "1" ||
    /HeadlessChrome|Playwright/iu.test(req.headers["user-agent"] ?? "")
  )
    return HttpServerResponse.empty({ status: 204 });

  const parsed = yield* req.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(2)),
    Effect.flatMap(Schema.decodeUnknownEffect(receipt, { onExcessProperty: "error" })),
    Effect.option,
  );

  if (Option.isNone(parsed)) return HttpServerResponse.empty({ status: 400 });
  const { documentId, event, properties } = parsed.value;
  const geo = Experiments.extractEdgeGeo(Experiments.decodeEdgeGeoEnvelope(req.source));

  const sent = yield* Effect.tryPromise({
    try: async (signal) => {
      const result = await fetch(settings.host + "/batch/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        body: JSON.stringify({
          api_key: settings.token,
          batch: [
            {
              event,
              distinct_id: documentId,
              properties: {
                ...properties,
                ...(geo.country ? { geo_country: geo.country } : undefined),
                ...(geo.region ? { geo_region: geo.region } : undefined),
                environment: settings.environment,
                release: settings.release,
                $process_person_profile: false,
                $ip: null,
              },
            },
          ],
        }),
      });

      await result.body?.cancel();

      return result.ok;
    },
    catch: () => new CaptureFailed(),
  }).pipe(Effect.orElseSucceed(() => false));

  return HttpServerResponse.empty({ status: sent ? 204 : 502 });
});
