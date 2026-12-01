import { timingSafeEqual } from "node:crypto";
import { Effect, Redacted } from "effect";
import { pinnedSearch, readBoundedBody } from "./candidate-pinned-search.ts";
import {
  digest,
  encodeCandidateReply,
  serveCandidateSlot,
  type CandidateSlot,
  type SlotStore,
} from "./candidate-slot.ts";
import { WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";

const path = "/api/internal/rewrite/candidate/v1/" + WINDOW_START + "/replay";
const origin = "https://junkyardindex.com";

const headers = { "cache-control": "private, no-store", "content-type": "application/json" };
const empty = (status: number) => new Response(null, { status, headers });

export function candidateRelay(
  storage: SlotStore,
  stage: Parameters<typeof pinnedSearch>[0],
  tokenSha256: string,
  send?: Parameters<typeof pinnedSearch>[1],
  now = Date.now,
) {
  if (!/^[a-f0-9]{64}$/u.test(tokenSha256))
    throw new CaptureFailed({ message: "Invalid dedicated candidate verifier." });
  const search = pinnedSearch(stage, send);

  return async (request: Request) => {
    if (request.url !== origin + path || request.method !== "POST") return empty(404);
    const bearer = /^Bearer ([0-9a-f]{64})$/u.exec(request.headers.get("authorization") ?? "")?.[1];

    if (
      !bearer ||
      !timingSafeEqual(Buffer.from(digest(bearer), "hex"), Buffer.from(tokenSha256, "hex"))
    )
      return empty(401);

    if (request.headers.get("content-type") !== "application/json" || !request.body)
      return empty(400);

    try {
      const body = await readBoundedBody(request.body, 512);

      const reply = await Effect.runPromise(
        serveCandidateSlot(body, storage, search, stage.version, now),
        { signal: request.signal },
      );

      return new Response(encodeCandidateReply(reply), { headers });
    } catch {
      // The underlying schema or transport cause may contain private fields.
      return empty(409);
    }
  };
}

export function candidateRelayClient(token: Redacted.Redacted<string>) {
  return async (command: CandidateSlot, signal: AbortSignal) => {
    const response = await fetch(origin + path, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        authorization: "Bearer " + Redacted.value(token),
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
    });

    if (!response.ok || !response.body)
      throw new CaptureFailed({
        message: "The private candidate relay has no completed measurement for this slot.",
      });

    return readBoundedBody(response.body, 128 * 1024);
  };
}
