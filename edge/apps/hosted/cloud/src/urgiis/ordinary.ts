import { nativeDocument } from "@junkyard-index/crawlers/urgiis-document";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { admit, finish } from "../crawl-budget/authority.ts";
import { type Completion, type GroupAdmission } from "../crawl-budget/protocol.ts";
import { sha256, type NativeArchive } from "../native-archive/body.ts";
import { NativeAttempt, validAttempt } from "../native-archive/contract.ts";
import { storeNativeDocument } from "../native-archive/store.ts";
import { urgiisReceiptTenant } from "./route.ts";

const noStore = { "cache-control": "private, no-store, no-transform" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers: noStore });
const limit = 4 * 1024 * 1024;

export function ordinaryOwner<E>(
  archive: Pick<NativeArchive<E>, "readIfSize">,
  day: string,
  runId: string,
  yard: string,
  stack: "vercel" | "cloudflare",
) {
  // One immutable object per physical yard and UTC day. Both senders read the
  // same bytes; a new deployment or a second run cannot claim the other role.
  const expected = JSON.stringify({ day, runId, yard, stack });

  return archive
    .readIfSize("ownership/urgiis/v1/" + day + "/" + yard, Buffer.byteLength(expected))
    .pipe(Effect.map((bytes) => !!bytes && Buffer.from(bytes).equals(Buffer.from(expected))));
}

async function boundedUrgiisBody(response: Response, prefixOnly = false) {
  const stream = response.body?.getReader();

  if (!stream && prefixOnly) return Buffer.alloc(0);

  if (!stream) throw new Error("Missing IIS response body.");
  let size = 0;
  const chunks: Uint8Array[] = [];

  try {
    for (;;) {
      const part = await stream.read();

      if (part.done) break;

      if (prefixOnly && size + part.value.length >= 500) {
        chunks.push(part.value.subarray(0, 500 - size));

        return Buffer.concat(chunks, 500);
      }

      size += part.value.length;

      if (size > limit) throw new Error("IIS response exceeds 4 MiB.");
      chunks.push(part.value);
    }

    if (prefixOnly) return Buffer.concat(chunks, size);
    const length = response.headers.get("content-length");

    if (
      !size ||
      (length !== null && !response.headers.has("content-encoding") && String(size) !== length)
    )
      throw new Error("Incomplete IIS response.");

    return Buffer.concat(chunks, size);
  } finally {
    await stream.cancel();
    stream.releaseLock();
  }
}

// Recovery reads the finished physical response only. A query reread needs
// cache provenance that the generic archive does not retain, so it stays held.
export function recoverUrgiisDocument<E>(a: NativeAttempt, archive: NativeArchive<E>) {
  return Effect.gen(function* () {
    const site = urgiisReceiptTenant(a);

    if (
      !validAttempt(a) ||
      !site ||
      new URL(a.url).search ||
      !(yield* ordinaryOwner(archive, a.day, a.runId, site.yard.code, a.stack))
    )
      return empty(409);
    const record = yield* readNativeAttempt(a, archive);

    if (record.kind !== "document") return empty(409);
    yield* Effect.try(() =>
      nativeDocument(new TextDecoder("utf-8", { fatal: true }).decode(record.bytes), site),
    );

    return HttpServerResponse.uint8Array(record.bytes, {
      headers: {
        ...noStore,
        "content-type": "application/octet-stream",
        "x-urgiis-sha256": record.sha256,
        "x-origin-content-type": "text/html",
        "x-urgiis-status": "200",
        "x-urgiis-attempt": a.attemptId,
      },
    });
  }).pipe(Effect.catch(() => Effect.succeed(empty(409))));
}

export function ordinaryUrgiisDocument<E>(
  a: NativeAttempt,
  archive: NativeArchive<E>,
  sessionCookie: string | null,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return Effect.gen(function* () {
    const site = urgiisReceiptTenant(a);

    if (
      !validAttempt(a) ||
      !site ||
      sessionCookie !== site.cookie ||
      a.stack !== "cloudflare" ||
      a.day !== new Date().toISOString().slice(0, 10)
    )
      return empty(400);

    if (!(yield* ordinaryOwner(archive, a.day, a.runId, site.yard.code, a.stack)))
      return empty(409);

    const request: GroupAdmission = {
      id: a.attemptId,
      source: a.source,
      destination: { kind: "group", url: new URL(a.url), method: "GET", localYards: a.localYards },
      native: {
        runId: a.runId,
        logicalKeySha256: a.logicalKeySha256,
        requestBodySha256: a.requestBodySha256,
      },
    };

    const start = performance.now();
    const grant = yield* admit("cloudflare", request, undefined, a.day);

    if (grant.decision !== "send") return empty(409);
    let outcome: Completion["outcome"] = { kind: "unanswered" };

    const read = Effect.gen(function* () {
      const init: RequestInit = {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(site.requestTimeoutMs),
        headers: {
          "user-agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
          accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          referer: site.origin + "/",
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "same-origin",
          "accept-language": "en-US,en;q=0.9",
          ...(sessionCookie && { cookie: sessionCookie }),
        },
      };

      if (
        performance.now() >= start + grant.validForMs ||
        new Date().toISOString().slice(0, 10) !== a.day
      )
        return empty(409);
      const r = yield* Effect.tryPromise(() => send(a.url, init));
      const retry = r.headers.get("retry-after");
      const challenge = r.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
      outcome = {
        kind: "response",
        status: r.status,
        challenge,
        retryAfter: retry && retry.length > 256 ? "invalid overlength Retry-After" : retry,
      };

      const headers = new Headers({
        ...noStore,
        "x-urgiis-attempt": a.attemptId,
        "x-urgiis-status": String(r.status),
      });

      for (const field of [
        "retry-after",
        "cf-cache-status",
        "cf-mitigated",
        "cf-ray",
        "server",
        "content-type",
      ]) {
        const value = r.headers.get(field);

        if (value !== null) headers.set("x-origin-" + field, value);
      }

      if (
        r.status !== 200 ||
        challenge ||
        r.redirected ||
        r.url !== a.url ||
        r.headers.has("content-range") ||
        r.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/html"
      ) {
        const bytes =
          r.status === 403 || r.status === 429
            ? yield* Effect.tryPromise(() => boundedUrgiisBody(r, true)).pipe(
                Effect.catch(() => Effect.succeed(Buffer.alloc(0))),
              )
            : yield* Effect.promise(async () => {
                await r.body?.cancel();

                return Buffer.alloc(0);
              });

        return HttpServerResponse.uint8Array(bytes, {
          status: 200,
          headers: { ...Object.fromEntries(headers), "x-urgiis-rejected": "1" },
        });
      }

      const bytes = yield* Effect.tryPromise(() => boundedUrgiisBody(r));
      const hash = sha256(bytes);

      const saved = yield* storeNativeDocument(
        a,
        { status: 200, contentType: "text/html", sha256: hash },
        bytes,
        archive,
      );

      if (saved !== 204) return empty(503);

      return HttpServerResponse.uint8Array(bytes, {
        headers: {
          ...Object.fromEntries(headers),
          "content-type": "application/octet-stream",
          "x-urgiis-sha256": hash,
        },
      });
    }).pipe(Effect.catch(() => Effect.succeed(empty(503))));

    // A terminal database failure leaves the attempt pending for reconciliation.
    const result = yield* read;

    return (yield* finish("cloudflare", { id: a.attemptId, outcome })) ? result : empty(409);
  });
}
