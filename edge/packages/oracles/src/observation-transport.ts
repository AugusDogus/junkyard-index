import { createHash } from "node:crypto";
import { CaptureFailed } from "./private-capture.ts";
import { observationPeriod } from "./search-observation-period.ts";
import { WINDOW_START } from "./hourly-shadow-inputs.ts";

export type Stream = "buyer" | "ssr";

const productionOrigin = "https://junkyardindex.com";
const receiptPath = "/api/internal/rewrite/receipts/v1/" + WINDOW_START + "/";
const sourcePath = "/api/internal/rewrite/";

export function slotName(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 47)
    throw new CaptureFailed({ message: "Observation slot must be between 0 and 47." });

  return String(index).padStart(2, "0");
}

export function receiptKey(stream: Stream, index: number) {
  return stream + "/" + slotName(index) + ".json";
}

export function sizeLimit(stream: Stream) {
  return stream === "buyer" ? 3 * 1024 * 1024 : 540672;
}

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function decodeReceipt(bytes: Uint8Array) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const decoded: unknown = JSON.parse(text);

    if (JSON.stringify(decoded) === text) return decoded;
  } catch {
    // Neither source text nor parse diagnostics can enter the operational log.
  }

  throw new CaptureFailed({ message: "Receipt must contain one compact canonical JSON document." });
}

async function bodyBytes(response: Response, cap: number) {
  if (!response.headers.get("content-type")?.match(/^application\/json(?:\s*;|$)/i)) {
    await response.body?.cancel();
    throw new CaptureFailed({ message: "Receipt response was not JSON." });
  }

  const reader = response.body?.getReader();

  if (!reader) throw new CaptureFailed({ message: "Missing observation response body." });
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const part = await reader.read();

      if (part.done) break;
      total += part.value.byteLength;

      if (total > cap) throw new CaptureFailed({ message: "Observation exceeded its byte cap." });
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export interface Roles {
  readonly buyer: string;
  readonly ssr: string;
  readonly receipts: string;
}

type Request = (url: URL, init: RequestInit) => Promise<Response>;

export function transport(roles: Roles, request: Request = fetch) {
  // Tests replace the network transport. Live credentials have one compiled-in origin.
  async function send(path: string, token: string, init: RequestInit) {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + token);
    headers.set("accept", "application/json");

    return request(new URL(path, productionOrigin), {
      ...init,
      headers,
      redirect: "error",
      cache: "no-store",
      // The source route can spend 60 seconds committing nonrepeatable stages.
      signal: AbortSignal.timeout(75_000),
    });
  }

  async function expectBytes(response: Response, cap: number) {
    if (response.status === 200) return bodyBytes(response, cap);
    await response.body?.cancel();
    throw new CaptureFailed({
      message: "Observation request returned HTTP " + response.status + ".",
    });
  }

  function sinkPath(key: string) {
    if (!/^(?:buyer|ssr)(?:\/(?:[0-3][0-9]|4[0-7])|-final)\.json$/.test(key))
      throw new CaptureFailed({ message: "Invalid observation receipt key." });

    return receiptPath + key;
  }

  async function get(key: string, limit: number) {
    const response = await send(sinkPath(key), roles.receipts, { method: "GET" });

    if (response.status !== 404) return expectBytes(response, limit);
    await response.body?.cancel();

    return null;
  }

  async function commit(key: string, bytes: Buffer, limit: number) {
    // A timed-out PUT may have committed. Only read-back can attest the stored bytes.
    const attempt = await send(sinkPath(key), roles.receipts, {
      method: "PUT",
      headers: { "content-type": "application/json", "if-none-match": "*" },
      body: Uint8Array.from(bytes),
    }).catch(() => null);

    if (attempt) {
      await attempt.body?.cancel();

      if (attempt.status < 500 && ![200, 201, 204, 412].includes(attempt.status))
        throw new CaptureFailed({ message: "Receipt PUT returned HTTP " + attempt.status + "." });
    }

    const durable = await get(key, limit);

    if (!durable || !bytes.equals(durable))
      throw new CaptureFailed({
        message: "Durable receipt is absent or differs from captured bytes.",
      });
  }

  async function source(stream: Stream, index: number) {
    slotName(index);

    const response = await send(sourcePath + stream + "-hour", roles[stream], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        observationPeriod.label === "dec01" ? { index } : { index, windowStart: WINDOW_START },
      ),
    });

    return expectBytes(response, sizeLimit(stream));
  }

  return { source, get, commit };
}
