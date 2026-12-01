import { Redacted } from "effect";
import { readBoundedBody } from "./candidate-pinned-search.ts";
import { WINDOW_START } from "./hourly-shadow-inputs.ts";
import { slotName } from "./observation-transport.ts";
import { CaptureFailed } from "./private-capture.ts";

export const candidateCaps = { buyer: 3 * 1024 * 1024, candidate: 3_670_016, slots: 2048 } as const;

type Kind = keyof typeof candidateCaps;

type Send = (url: URL, init: RequestInit) => Promise<Response>;

const base = "https://junkyardindex.com/api/internal/rewrite/candidate/v1/" + WINDOW_START + "/";
const fail = (message: string) => new CaptureFailed({ message });

export function candidateArchive(token: Redacted.Redacted<string>, send: Send = fetch) {
  function call(path: string, init: RequestInit) {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + Redacted.value(token));
    headers.set("accept", "application/json");

    return send(new URL(path, base), {
      ...init,
      headers,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  }

  async function get(kind: Kind, index: number) {
    const response = await call(kind + "/" + slotName(index) + ".json", { method: "GET" });

    if (response.status === 404) {
      await response.body?.cancel();

      return null;
    }

    if (
      response.status !== 200 ||
      !response.body ||
      !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")
    ) {
      await response.body?.cancel();
      throw fail(
        "Candidate archive GET returned an invalid response with status " + response.status + ".",
      );
    }

    return readBoundedBody(response.body, candidateCaps[kind]);
  }

  async function admit(index: number, buyerSha256: string) {
    slotName(index);

    const r = await call("admit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, windowStart: WINDOW_START, index, buyerSha256 }),
    });

    await r.body?.cancel();

    if (r.status !== 201)
      throw fail(
        "Candidate scan admission was not newly acknowledged. Do not repeat a possibly consumed scan.",
      );
  }

  async function publish(index: number, bytes: string) {
    if (Buffer.byteLength(bytes) > candidateCaps.candidate)
      throw fail("Candidate supplement exceeded the private archive byte cap.");

    const r = await call("candidate/" + slotName(index) + ".json", {
      method: "PUT",
      headers: { "if-none-match": "*", "content-type": "application/json" },
      body: bytes,
    }).catch(() => null);

    if (r) {
      await r.body?.cancel();

      if (r.status < 500 && ![201, 412].includes(r.status))
        throw fail("Candidate supplement PUT returned HTTP " + r.status + ".");
    }

    if ((await get("candidate", index)) !== bytes)
      throw fail("Candidate supplement readback differs or is missing after its conditional PUT.");
  }

  return { get, admit, publish };
}
