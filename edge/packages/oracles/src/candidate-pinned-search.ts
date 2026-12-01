import { Redacted, Schema } from "effect";
import type { CandidateRequest } from "./hourly-candidate-plan.ts";
import { WorkerPage } from "./candidate-slot.ts";
import { CaptureFailed } from "./private-capture.ts";

const versionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const api = /^https:\/\/junkyard-index-rewrite-api-parallel-[a-z0-9]+\.augusdogus\.workers\.dev$/u;

const fail = (message: string) => new CaptureFailed({ message });

type StageFetch = (url: URL, options: RequestInit) => Promise<Response>;

export function pinnedSearch(
  stage: { version: string; origin: string; oracle: Redacted.Redacted<string> },
  send: StageFetch = fetch,
) {
  if (!versionId.test(stage.version) || !api.test(stage.origin))
    throw fail(
      "Pin the verified parallel API deployment and its Workers version before starting the relay.",
    );
  const hostname = new URL(stage.origin).hostname;
  const preview = "https://" + stage.version.slice(0, 8) + "-" + hostname;

  return async (request: CandidateRequest, signal: AbortSignal) => {
    const buyer = request.hidden.length > 0;
    const url = new URL(buyer ? "/internal/buyer-search" : "/internal/search", preview);

    const body = buyer
      ? { access: { tier: "full", hiddenSources: request.hidden }, spec: request.spec }
      : request.spec;

    const started = performance.now();

    const response = await send(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        authorization: "Bearer " + Redacted.value(stage.oracle),
        "content-type": "application/json",
        "cache-control": "no-store",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok || !response.body)
      throw fail("The pinned candidate preview did not return a search page.");
    const bytes = await readBoundedBody(response.body, 8 * 1024 * 1024);

    const result = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          nbHits: WorkerPage.fields.nbHits,
          hits: WorkerPage.fields.hits,
        }),
      ),
    )(bytes);

    return { ...result, elapsedMs: Math.round(performance.now() - started) };
  };
}

export async function readBoundedBody(body: ReadableStream<Uint8Array>, max: number) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const next = await reader.read();

      if (next.done) break;
      size += next.value.byteLength;

      if (size > max) {
        await reader.cancel();
        throw fail("The candidate response exceeded its byte limit.");
      }

      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }

  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    Buffer.concat(chunks, size),
  );
}
