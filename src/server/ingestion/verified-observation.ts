import { createHash } from "node:crypto";

export async function verifiedBytes(
  source: "Bristol" | "Tulsa",
  response: Response,
  length: number,
  digest: string,
  signal: AbortSignal,
) {
  if (!response.body)
    throw new Error(
      source + " observation has no body. Keep the current checkpoint.",
    );
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const hash = createHash("sha256");
  let count = 0;
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      count += chunk.value.byteLength;
      if (count > length) break;
      chunks.push(chunk.value);
      hash.update(chunk.value);
    }
    if (count !== length || hash.digest("hex") !== digest)
      throw new Error(
        source +
          " observation byte count or digest differs. Keep the current checkpoint and reconcile the receipt.",
      );
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, count),
    );
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
