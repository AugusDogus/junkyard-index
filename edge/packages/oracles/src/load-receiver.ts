import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import type { LoadCall } from "./load-window.ts";
import { CaptureFailed } from "./private-capture.ts";

const Answer = Schema.Struct({
  nbHits: Schema.Natural,
  hits: Schema.Array(Schema.Struct({ vin: Schema.NonEmptyString })).check(Schema.isMaxLength(100)),
});

export const loopbackOrigin = (value: string) => {
  const url = URL.parse(value);

  return url &&
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    url.port &&
    url.href === url.origin + "/"
    ? url.origin
    : undefined;
};

export function receiveLocal(origin: string, call: LoadCall) {
  return Effect.gen(function* () {
    if (!loopbackOrigin(origin))
      return yield* new CaptureFailed({
        message: "Choose the disposable fixture on http://127.0.0.1 with an explicit port.",
      });
    const url = new URL(call.path, origin);

    if (url.origin !== origin || url.pathname !== "/api/dashboard/search")
      return yield* new CaptureFailed({
        message: "The replay path is outside the buyer search fixture.",
      });

    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(url, {
          signal,
          redirect: "manual",
          headers: { "x-load-fixture-grant": call.grant },
        });

        if (
          response.status !== 200 ||
          response.headers.get("x-load-effective-grant") !== call.grant
        )
          return null;
        const header = response.headers.get("x-load-receiver-ms");
        const version = response.headers.get("x-load-receiver-version");

        const ms = Number(header);

        if (!header || !/^\d+(\.\d+)?$/u.test(header) || !Number.isFinite(ms) || !version)
          return null;

        if (!response.body) return null;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;

        try {
          for (;;) {
            const part = await reader.read();

            if (part.done) break;
            bytes += part.value.byteLength;

            if (bytes > 2 * 1024 * 1024) {
              await reader.cancel();

              return null;
            }

            chunks.push(part.value);
          }
        } finally {
          reader.releaseLock();
        }

        const body = Buffer.concat(chunks, bytes).toString("utf8");

        return { body, ms, version, bytes };
      },
      catch: () =>
        new CaptureFailed({
          message: "Local buyer request failed. Drain outstanding work before starting a new run.",
        }),
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(
        () =>
          new CaptureFailed({
            message: "The local buyer request failed or exceeded 15 seconds. Stop this load level.",
          }),
      ),
    );

    if (!result)
      return yield* new CaptureFailed({
        message: "The fixture returned an unexpected status, grant or receiver timing.",
      });

    const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Answer))(result.body).pipe(
      Effect.mapError(
        () => new CaptureFailed({ message: "Receiver returned an invalid buyer page." }),
      ),
    );

    const digest = createHash("sha256")
      .update(page.hits.map((h) => h.vin).join("\n"))
      .digest("hex");

    if (
      page.nbHits !== call.expectedCount ||
      page.hits.length !== call.visible ||
      digest !== call.orderedVinSha256
    )
      return yield* new CaptureFailed({
        message: "Receiver count or ordered VINs differ from the frozen answer. Stop the run.",
      });

    return { receiverMs: result.ms, version: result.version, bytes: result.bytes };
  });
}
