import { createHash } from "node:crypto";
import { crawlTraffic } from "./crawl-traffic";
import type { PypNativeResponse } from "./pyp-native-observer";
import type {
  PypNativeCheckpoint,
  SealPypChunk,
} from "./pyp-native-checkpoint";

const origin = "https://junkyard-index-native-receipts.augusdogus.workers.dev";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = (body: Uint8Array) =>
  createHash("sha256").update(body).digest("hex");

type Receipt = {
  attemptId: string;
  receivedAt: number;
  bytes: number;
  sha256: string;
};
type Page = { yard: string; page: number; body: Receipt };
type Write = (
  day: string,
  kind: "bodies" | "checkpoints",
  hash: string,
  body: Uint8Array,
) => Promise<void>;

export function pypArchiveWriter(
  key: string,
  runId: string,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Write {
  return async (day, kind, hash, body) => {
    if (!/^[0-9a-f]{64}$/.test(key) || !uuid.test(runId))
      throw new Error("Invalid PYP archive credential or ordinary run UUID.");
    // Archive transport must never enter per-yard dispatch totals.
    const result = await crawlTraffic.exit(() =>
      send(origin + "/v1/pyp/" + day + "/" + runId + "/" + kind + "/" + hash, {
        method: "PUT",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/octet-stream",
        },
        body: new Uint8Array(body),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      }),
    );
    await result.body?.cancel();
    if (
      result.status !== 204 ||
      result.headers.get("etag") !== '"' + hash + '"'
    )
      throw new Error(
        "PYP archive failed immutable readback. This checkpoint has no native evidence.",
      );
  };
}

export function collectPypNative(
  runId: string,
  captureDay: string,
  write: Write,
) {
  const work = new Set<Promise<void>>();
  let inFlight = 0;
  let directory: Receipt | undefined;
  const pages: Page[] = [];
  let incomplete = false;

  // Start writes on the side. A slow archive may withhold evidence, but cannot
  // stretch the ordinary request cadence or accumulate a full source run in RAM.
  async function capture(response: PypNativeResponse) {
    if (incomplete) return;
    const day = new Date(response.receivedAt).toISOString().slice(0, 10);
    if (
      day !== captureDay ||
      inFlight + response.body.byteLength > 16 * 1024 * 1024 ||
      work.size >= 4
    ) {
      incomplete = true;
      return;
    }
    const { body, attemptId, receivedAt } = response;
    const ref = {
      attemptId,
      receivedAt,
      bytes: body.byteLength,
      sha256: sha(body),
    };
    if (response.kind === "directory") {
      if (directory || pages.length) {
        incomplete = true;
        return;
      }
      directory = ref;
    } else {
      if (!directory || pages.length >= 100) {
        incomplete = true;
        return;
      }
      pages.push({ yard: response.yard, page: response.page, body: ref });
    }
    inFlight += body.byteLength;
    const task = Promise.resolve()
      .then(() => write(day, "bodies", ref.sha256, body))
      .catch(() => {
        incomplete = true;
      })
      .finally(() => {
        inFlight -= body.byteLength;
        work.delete(task);
      });
    work.add(task);
  }

  const seal: SealPypChunk = async (checkpoint: PypNativeCheckpoint) => {
    await Promise.all(work);
    if (
      incomplete ||
      !directory ||
      pages.length !== checkpoint.pages ||
      checkpoint.runId !== runId
    )
      return null;
    const day = new Date(checkpoint.sourceStartedAt).toISOString().slice(0, 10);
    const start = Date.parse(day + "T00:00:00Z");
    let last = checkpoint.sourceStartedAt;
    const ids = new Set<string>();
    for (const receipt of [directory, ...pages.map((entry) => entry.body)]) {
      if (
        !uuid.test(receipt.attemptId) ||
        ids.has(receipt.attemptId) ||
        receipt.receivedAt < last ||
        receipt.receivedAt >= start + 86400000
      )
        return null;
      ids.add(receipt.attemptId);
      last = receipt.receivedAt;
    }
    const body = new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        source: "pyp",
        day,
        checkpoint,
        directory,
        pages,
      }),
    );
    const hash = sha(body);
    await write(day, "checkpoints", hash, body);
    return hash;
  };
  return { capture, seal };
}
