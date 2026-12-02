import { get, put } from "@vercel/blob";

// The Blob SDK can sleep inside a retry even after abort. Bound observation
// time so a failed private write cannot exhaust the next checkpoint's budget.
export async function retainPrivateCrawlBlob(
  path: string,
  bytes: Buffer,
  token: string,
  contentType: string,
  source: string,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      writeAndRead(path, bytes, token, contentType, source, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            Error(`Timed out retaining ${source} evidence. Hold its day.`),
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
  contentType: string,
  source: string,
  signal: AbortSignal,
) {
  const written = await put(path, bytes, {
    token,
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType,
    abortSignal: signal,
  });
  if (written.pathname !== path)
    throw Error(`Unexpected ${source} evidence pathname.`);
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
      `${source} evidence metadata differs on readback. Hold its day.`,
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
        throw Error(`${source} evidence differs on readback. Hold its day.`);
      }
      offset += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== bytes.length)
    throw Error(`${source} evidence readback was truncated. Hold its day.`);
}
