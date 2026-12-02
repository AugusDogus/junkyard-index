import { get, put } from "@vercel/blob";
import type { ChesterfieldAcceptedSnapshot } from "./chesterfield-chunk-receipt";
import type { CapturePorts } from "./chesterfield-observed";
import { wireHash } from "./chesterfield-wire";

export function configuredChesterfieldArchive(
  runId: string,
  blobToken: string,
): CapturePorts | null {
  if (process.env.CHESTERFIELD_PASSIVE_CAPTURE !== "true") return null;
  const origin = process.env.CRAWL_BUDGET_ORIGIN,
    key = process.env.CRAWL_BUDGET_VERCEL_KEY;
  if (
    !origin ||
    !/^https:\/\/junkyard-index-rewrite-crawlbu[a-z0-9-]+\.augusdogus\.workers\.dev$/.test(
      origin,
    ) ||
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      runId,
    )
  ) {
    console.error(
      "Chesterfield passive capture is unavailable. Restore the private CrawlBudget origin, credential and run UUID. The ordinary crawl is continuing.",
    );
    return null;
  }
  return {
    async send(id, headers, bytes, signal) {
      const r = await fetch(
        origin + "/v1/vercel/chesterfield/attempt/" + id + "/observed",
        {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { ...headers, authorization: "Bearer " + key },
          body: new Uint8Array(bytes),
        },
      );
      await r.body?.cancel();
      if (
        r.status !== 204 ||
        r.headers.get("etag") !== '"' + headers["x-native-sha256"] + '"'
      )
        throw Error(
          "Chesterfield archive did not verify the physical attempt " +
            id +
            ". Hold its day.",
        );
    },
    async retain(journal) {
      const bytes = Buffer.from(JSON.stringify(journal));
      const sha = wireHash(bytes);
      const path =
        "chesterfield-observations/" +
        new Date(journal.startedAt).toISOString().slice(0, 10) +
        "/" +
        runId +
        "/" +
        journal.chunkId +
        "-" +
        sha +
        ".json";
      await retainPrivateBytes(path, bytes, blobToken);
    },
  };
}

// The Blob SDK can sleep inside a retry even after abort. Bound observation
// time so a failed private write cannot exhaust the next checkpoint's budget.
async function retainPrivateBytes(path: string, bytes: Buffer, token: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      writeAndRead(path, bytes, token, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            Error("Timed out retaining Chesterfield evidence. Hold its day."),
          );
        }, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function writeAndRead(
  path: string,
  bytes: Buffer,
  token: string,
  signal: AbortSignal,
) {
  const written = await put(path, bytes, {
    token,
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: "application/json",
    abortSignal: signal,
  });
  if (written.pathname !== path)
    throw Error("Unexpected Chesterfield evidence pathname.");
  const stored = await get(path, {
    token,
    access: "private",
    useCache: false,
    abortSignal: signal,
    headers: { "accept-encoding": "identity" },
  });
  if (
    stored?.statusCode !== 200 ||
    stored.blob.pathname !== path ||
    stored.blob.size !== bytes.length
  ) {
    await stored?.stream?.cancel();
    throw Error(
      "Chesterfield evidence metadata differs on readback. Hold its day.",
    );
  }
  const reader = stored.stream.getReader();
  let offset = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (
        !bytes.subarray(offset, offset + part.value.length).equals(part.value)
      ) {
        await reader.cancel();
        throw Error("Chesterfield evidence differs on readback. Hold its day.");
      }
      offset += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== bytes.length)
    throw Error("Chesterfield evidence readback was truncated. Hold its day.");
}

export async function retainChesterfieldAccepted(
  value: ChesterfieldAcceptedSnapshot,
  token: string,
) {
  const bytes = Buffer.from(JSON.stringify(value));
  const day = new Date(value.ordinary.acceptedAt).toISOString().slice(0, 10);
  const path = `chesterfield-accepted/${day}/${value.ordinary.legacyRunId}/${wireHash(bytes)}.json`;
  await retainPrivateBytes(path, bytes, token);
}
