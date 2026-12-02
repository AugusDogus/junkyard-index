import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { fetchCrawlDocument } from "./crawl-traffic";
import { observeNativeSocket } from "./native-socket-observation";
import { PULLNSAVE_INVENTORY_PAGE_URL } from "./pullnsave-config";
import {
  PULLNSAVE_BODY_LIMIT,
  PULLNSAVE_CHUNK_BYTES,
  PULLNSAVE_SEARCH_URL,
  type PullNSaveChunk,
} from "./pullnsave-receipt";

type Row = PullNSaveChunk["responses"][number];
const observation = new AsyncLocalStorage<{
  rows: Array<Promise<Row | null>>;
  transport: typeof fetchCrawlDocument;
}>();

async function readBounded(response: Response) {
  const reader = response.clone().body?.getReader();
  if (!reader) return null;
  const buffers: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return length > 0 ? Buffer.concat(buffers, length) : null;
      length += value.length;
      if (length > PULLNSAVE_BODY_LIMIT) return null;
      buffers.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Return the untouched ordinary fetch response. The bounded copy is joined
 * only after the chunk's existing connector has finished using the body. */
export const observePullNSaveDocument: typeof fetchCrawlDocument = async (
  url,
  init,
  yard,
) => {
  const capture = observation.getStore();
  if (!capture) return fetchCrawlDocument(url, init, yard);
  const { rows, transport } = capture;
  const method = init.method ?? "GET";
  if (
    rows.length > 11 ||
    !(
      (url === PULLNSAVE_INVENTORY_PAGE_URL && method === "GET") ||
      (url === PULLNSAVE_SEARCH_URL &&
        method === "POST" &&
        typeof init.body === "string")
    )
  ) {
    if (rows.length <= 11) rows.push(Promise.resolve(null));
    return transport(url, init, yard);
  }
  const { trace, result } = observeNativeSocket(url, method, () =>
    transport(url, init, yard),
  );
  // Preserve dispatch order even if response completion moves between tasks.
  rows.push(
    result
      .then(async (response): Promise<Row | null> => {
        if (
          response.url !== url ||
          response.redirected ||
          response.status !== 200 ||
          response.headers.has("content-range") ||
          response.headers.get("cf-mitigated")?.toLowerCase() === "challenge"
        )
          return null;
        const body = await readBounded(response);
        const size = response.headers.get("content-length");
        if (
          body === null ||
          (size !== null &&
            !response.headers.has("content-encoding") &&
            size !== String(body.length)) ||
          trace.sends !== 1 ||
          trace.status !== 200 ||
          trace.sentAt === undefined ||
          trace.receivedAt === undefined ||
          trace.finishedAt === undefined ||
          trace.receivedAt < trace.sentAt ||
          trace.finishedAt < trace.receivedAt
        )
          return null;
        return {
          url,
          method,
          requestBody: typeof init.body === "string" ? init.body : null,
          status: 200,
          sentAt: trace.sentAt,
          receivedAt: trace.receivedAt,
          finishedAt: trace.finishedAt,
          sha256: createHash("sha256").update(body).digest("hex"),
          bytes: body.length,
          body: body.toString("base64"),
        };
      })
      .catch(() => null),
  );
  return result;
};

export async function capturePullNSaveChunk<
  T extends { status: string; pagesProcessed: number },
>(page: number, work: () => Promise<T>, transport = fetchCrawlDocument) {
  const rows: Array<Promise<Row | null>> = [];
  const value = await observation.run({ rows, transport }, work);
  if (
    (value.status !== "complete" && value.status !== "paused") ||
    rows.length !== value.pagesProcessed + 1 ||
    rows.length < 2 ||
    rows.length > 11 ||
    (value.status === "paused" && value.pagesProcessed !== 10)
  )
    return { value, receipt: null };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const responses = await Promise.race([
      Promise.all(rows),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 1000);
      }),
    ]);
    if (!responses) return { value, receipt: null };
    const present = responses.filter((row) => row !== null);
    if (
      present.length !== responses.length ||
      present.reduce((sum, row) => sum + row.bytes, 0) > PULLNSAVE_CHUNK_BYTES
    )
      return { value, receipt: null };
    const receipt: PullNSaveChunk = {
      page,
      status: value.status,
      responses: present,
    };
    return { value, receipt };
  } finally {
    clearTimeout(timeout);
  }
}
