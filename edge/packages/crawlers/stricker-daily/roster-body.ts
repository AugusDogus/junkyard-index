import { createHash } from "node:crypto";
import { hollanderBodyLimit } from "../src/hollanderstores/roster.ts";

export const maxBytes = hollanderBodyLimit("strickerauto");

export function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function rosterClaim(headers: Headers) {
  const size = headers.get("x-roster-bytes") ?? "";
  const digest = headers.get("x-roster-sha256") ?? "";

  if (
    headers.get("content-type") !== "application/octet-stream" ||
    headers.has("content-encoding") ||
    headers.has("content-range") ||
    !/^[1-9]\d*$/.test(size) ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    (headers.has("content-length") && headers.get("content-length") !== size)
  )
    return new Response(null, { status: 400 });

  const bytes = Number(size);

  if (bytes > maxBytes) return new Response(null, { status: 413 });

  return { bytes, digest };
}

interface RosterClaim {
  readonly bytes: number;
  readonly digest: string;
}

export async function readRoster(request: Request, claim: RosterClaim) {
  const reader = request.body?.getReader();

  if (!reader) throw new Error("Missing roster body.");
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]);

  // Cancel pending reads even if the sender stalls after the first chunk.
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };

  signal.addEventListener("abort", cancel, { once: true });

  try {
    const bytes = new Uint8Array(claim.bytes);
    let used = 0;

    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();

      if (chunk.done) break;

      if (chunk.value.byteLength > bytes.length - used) {
        cancel();
        throw new Error("Roster exceeds its claimed byte count.");
      }

      bytes.set(chunk.value, used);
      used += chunk.value.byteLength;
    }

    signal.throwIfAborted();

    if (used !== bytes.length || sha256(bytes) !== claim.digest)
      throw new Error("Roster byte count or checksum disagrees with its admission record.");

    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
