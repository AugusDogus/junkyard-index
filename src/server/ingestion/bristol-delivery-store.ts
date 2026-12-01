import { randomUUID } from "node:crypto";
import { get, list, put } from "@vercel/blob";
import { bristolIdentityReadback } from "./bristol-blob-identity";
import {
  BristolReceipt,
  bristolReceiptName,
  bristolStepPrefix,
  reconcileBristolDeliveries,
  type BristolStep,
  type BristolBatch,
} from "./bristol-delivery-receipt";

type Client = {
  get: typeof get;
  list: (
    options: import("@vercel/blob").ListCommandOptions,
  ) => Promise<import("@vercel/blob").ListBlobResult>;
  put: typeof put;
};
const blob: Client = { get, list, put };
const options = (token: string) => ({
  token,
  abortSignal: AbortSignal.timeout(3000),
});
const maxBytes = 16384;
const maxWindowBytes = 2 * 1024 * 1024;

async function receiptBytes(
  stream: ReadableStream<Uint8Array>,
  size: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.length > size - offset) {
        await reader.cancel();
        throw Error("Oversized private Bristol delivery receipt");
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== size)
    throw Error("Truncated private Bristol delivery receipt");
  return bytes;
}

export function bristolDeliveryWriter(
  step: BristolStep,
  token: string,
  client: Pick<Client, "put"> = blob,
  mirror?: (pathname: string, bytes: Uint8Array) => void,
) {
  const invocation = randomUUID();
  return async (value: BristolReceipt) => {
    try {
      const prefix = bristolStepPrefix(step);
      const body = JSON.stringify(BristolReceipt.parse(value));
      const path = prefix + invocation + "/" + bristolReceiptName(value);
      if (mirror) {
        try {
          mirror(path, Buffer.from(body));
        } catch {
          console.error(
            "Could not schedule a Bristol archive readback. Exclude this source step until its mirror verifies.",
          );
        }
      }
      const stored = await client.put(path, body, {
        ...options(token),
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: false,
      });
      if (stored.pathname !== path)
        throw Error("Unexpected private Bristol receipt path");
    } catch {
      // Failing a crawl here would retry the yard. The native workflow supplies the
      // expected step independently; the judge rejects a missing plan or outcome.
      console.error(
        "Could not persist a Bristol delivery receipt. Exclude this source step until its complete private receipts verify.",
      );
    }
  };
}

export async function captureBristolDeliveries(
  steps: readonly BristolStep[],
  token: string,
  client: Pick<Client, "get" | "list"> = blob,
) {
  if (!steps.length || steps.length > 256)
    throw Error("Expected 1 to 256 native Bristol chunk attempts");
  let totalBytes = 0;
  let totalObjects = 0;
  const files = new Map<string, Uint8Array>();
  const results = [];
  const sourceReports: (BristolBatch & { owner: BristolStep })[] = [];
  for (const step of steps) {
    const prefix = bristolStepPrefix(step);
    const receipts = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.list({
        ...options(token),
        prefix,
        limit: 65,
        cursor,
      });
      if (page.blobs.length + receipts.length > 65 || page.blobs.length === 0)
        throw Error("Missing or oversized native Bristol delivery listing");
      for (const listed of page.blobs) {
        if (
          !listed.pathname.startsWith(prefix) ||
          !Number.isSafeInteger(listed.size) ||
          !listed.etag ||
          listed.etag.startsWith("W/") ||
          listed.size < 1 ||
          listed.size > maxBytes
        )
          throw Error("Invalid private Bristol Blob metadata");
        totalBytes += listed.size;
        if (++totalObjects > 1256 || totalBytes > maxWindowBytes)
          throw Error("Bristol receipt window exceeds 1256 objects or 2 MiB");
        const stored = await client.get(listed.pathname, {
          ...options(token),
          access: "private",
          useCache: false,
          headers: { "accept-encoding": "identity" },
        });
        if (
          !stored ||
          stored.statusCode !== 200 ||
          stored.blob.pathname !== listed.pathname ||
          !bristolIdentityReadback(stored.headers, stored.blob.etag) ||
          stored.blob.size !== listed.size ||
          stored.blob.etag !== listed.etag
        ) {
          await stored?.stream?.cancel();
          throw Error(
            "Private Bristol receipt changed between listing and readback",
          );
        }
        const bytes = await receiptBytes(stored.stream, listed.size);
        const value = BristolReceipt.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
        if (!Buffer.from(JSON.stringify(value)).equals(bytes))
          throw Error(
            "Private Bristol receipt differs from the producer's canonical JSON",
          );
        if (value.kind === "plan") {
          for (const batch of value.batches)
            sourceReports.push({ ...batch, owner: step });
        }
        files.set(listed.pathname, bytes);
        receipts.push({ pathname: listed.pathname, body: value });
      }
      if (!page.hasMore) {
        if (page.cursor)
          throw Error("Bristol Blob returned a cursor on a terminal page");
        break;
      }
      if (!page.cursor || cursors.has(page.cursor) || receipts.length >= 65)
        throw Error("Incomplete Bristol Blob pagination");
      cursors.add(page.cursor);
      cursor = page.cursor;
    } while (cursor);
    results.push({ prefix, receipts });
  }
  return {
    deliveries: reconcileBristolDeliveries(results),
    files,
    sourceReports,
  };
}

export async function readBristolDeliveries(
  steps: readonly BristolStep[],
  token: string,
  client: Pick<Client, "get" | "list"> = blob,
) {
  return (await captureBristolDeliveries(steps, token, client)).deliveries;
}
