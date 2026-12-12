import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { BristolStep } from "./bristol-delivery-receipt";
import type { ChesterfieldChunkReceipt } from "./chesterfield-chunk-receipt";
import type { ChesterfieldYardName } from "./chesterfield-donor";
import { crawlTraffic } from "./crawl-traffic";
import {
  installChesterfieldWireObserver,
  observeRequest,
  wireDay,
  wireHash,
  type WireAttempt,
  type NativeRead,
  type PhotoDonor,
} from "./chesterfield-wire";

type Payload =
  | { kind: "html"; bytes: Uint8Array }
  | { kind: "redirect"; location: string }
  | {
      kind: "image";
      bytes: Uint8Array;
      mime: "image/png" | "image/jpeg";
      decoded: string;
    };
type Binding = {
  yard: ChesterfieldYardName;
  stock: string;
  originalTargetSha256: string;
  hash: string;
  catalogAttemptId: string;
  catalogSha256: string;
};
type Journal = {
  version: 1;
  runId: string;
  chunkId: string;
  stepId: string;
  stepAttempt: number;
  cursorSha256: string;
  next: { cursorSha256: string; pagesProcessed: number; status: string } | null;
  startedAt: number;
  closedAt: number;
  complete: boolean;
  attempts: WireAttempt[];
  cacheHits: Binding[];
};
type ArchiveResponseFailure = {
  reason: "unexpected-status" | "etag-mismatch" | "response-cancel-failed";
  httpStatus: number;
};
export type CapturePorts = {
  send: (
    id: string,
    headers: Record<string, string>,
    body: Uint8Array,
    signal: AbortSignal,
  ) => Promise<void | ArchiveResponseFailure>;
  retain: (journal: Journal) => Promise<void>;
};
const empty = new Uint8Array(0);
const active = new AsyncLocalStorage<ReturnType<typeof collector>>();
function outside<T>(work: () => T) {
  return wireDay.exit(() => active.exit(() => crawlTraffic.exit(work)));
}
function collector(runId: string, ports: CapturePorts) {
  const cacheHits: Binding[] = [];
  let failedUpload:
    | { attemptId: string; response?: ArchiveResponseFailure }
    | undefined;
  let skippedQueuedUploads = 0;
  let catalog: { catalogAttemptId: string; catalogSha256: string } | null =
    null;
  let complete = true,
    pendingBytes = 0;
  const controller = new AbortController();
  let pending: Promise<void> = Promise.resolve();
  function record(read: NativeRead | undefined, payload: Payload) {
    if (!read) return null;
    const attempt = read.sends.at(0);
    if (
      !attempt ||
      read.sends.length !== 1 ||
      attempt.receivedAt === null ||
      attempt.finishedAtMs === null ||
      attempt.status === null ||
      attempt.challenge ||
      (payload.kind !== "redirect" && attempt.status !== 200)
    ) {
      complete = false;
      return null;
    }
    const body = payload.kind === "redirect" ? empty : payload.bytes;
    const sha = wireHash(body);
    if (
      (payload.kind === "redirect" &&
        attempt.locationSha256 !==
          wireHash(new URL(payload.location, read.url).href)) ||
      (payload.kind === "image" && sha !== payload.decoded)
    ) {
      complete = false;
      return null;
    }
    attempt.bodySha256 = sha;
    if (read.role.kind === "catalog" && attempt.method === "POST")
      catalog = { catalogAttemptId: attempt.id, catalogSha256: sha };
    const headers: Record<string, string> = {
      "content-type":
        payload.kind === "html"
          ? "text/html"
          : payload.kind === "image"
            ? payload.mime
            : "application/octet-stream",
      "x-native-day": new Date(attempt.sentAtMs).toISOString().slice(0, 10),
      "x-native-run": runId,
      "x-native-logical-sha256": wireHash(read.role.key),
      "x-native-method": attempt.method,
      "x-native-target": read.url,
      "x-native-target-sha256": attempt.urlSha256,
      "x-native-request-sha256":
        read.role.kind === "catalog"
          ? read.role.requestBodySha256
          : wireHash(""),
      "x-native-yards":
        read.role.kind === "catalog" ? "" : read.role.donor.yard,
      "x-native-status": String(attempt.status),
      "x-native-sha256": sha,
      "x-native-sent-at": String(attempt.sentAtMs),
      "x-native-received-at": String(attempt.receivedAt),
      "x-native-finished-at": String(attempt.finishedAtMs),
    };
    if (read.role.kind === "photo") {
      headers["x-native-donor"] = JSON.stringify(read.role.donor);
      if (read.role.redirectFrom)
        headers["x-native-redirect-from"] = read.role.redirectFrom;
    }
    if (payload.kind === "redirect")
      headers["x-native-location"] = payload.location;
    if (payload.kind === "image")
      headers["x-native-decoded-sha256"] = payload.decoded;
    if (pendingBytes + body.byteLength > 16 * 1024 * 1024) {
      complete = false;
      return null;
    }
    pendingBytes += body.byteLength;
    pending = pending
      .then(async () => {
        if (!complete || controller.signal.aborted) {
          complete = false;
          if (failedUpload) skippedQueuedUploads++;
          return;
        }
        const failure = await outside(() =>
          ports.send(attempt.id, headers, body, controller.signal),
        );
        if (failure) {
          failedUpload = { attemptId: attempt.id, response: failure };
          complete = false;
        }
      })
      .catch(() => {
        failedUpload = { attemptId: attempt.id };
        complete = false;
      })
      .finally(() => {
        pendingBytes -= body.byteLength;
      });
    return attempt.id;
  }
  function donor(
    yard: ChesterfieldYardName,
    stock: string,
    raw: string,
  ): PhotoDonor | null {
    if (!catalog || !/^\d{12}$/.test(stock)) {
      complete = false;
      return null;
    }
    return { ...catalog, yard, stock, originalTargetSha256: wireHash(raw) };
  }
  return {
    record,
    donor,
    cacheHits,
    fail: () => {
      complete = false;
    },
    finish: async (chunkId: string) => {
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        await pending;
        if (failedUpload) {
          console.error(
            "Chesterfield private observed upload failed. Hold the day and reconcile the attempt with the private receiver using retained evidence only.",
            {
              chunkId,
              attemptId: failedUpload.attemptId,
              reason: failedUpload.response?.reason ?? "send-failed",
              httpStatus: failedUpload.response?.httpStatus ?? null,
              skippedQueuedUploads,
            },
          );
        }
        return complete;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function captureChesterfieldChunk<
  T extends { cursor: unknown; pagesProcessed: number; status: string },
>(
  step: BristolStep,
  cursorSha256: string,
  ports: CapturePorts,
  work: () => Promise<T>,
) {
  const attempts: WireAttempt[] = [];
  const day = { attempts, overflow: false };
  const capture = collector(step.runId, ports);
  const chunkId = randomUUID(),
    startedAt = Date.now();
  installChesterfieldWireObserver();
  let receipt: ChesterfieldChunkReceipt | null = null;
  let next: Journal["next"] = null;
  let value: T;
  try {
    value = await wireDay.run(day, () => active.run(capture, work));
    next = {
      cursorSha256: wireHash(JSON.stringify(value.cursor)),
      pagesProcessed: value.pagesProcessed,
      status: value.status,
    };
  } finally {
    const closedAt = Date.now();
    const recorded = await capture.finish(chunkId);
    const complete =
      next !== null &&
      next.status !== "failed" &&
      recorded &&
      !day.overflow &&
      attempts.length > 0 &&
      attempts.every(
        (a) =>
          a.finishedAtMs !== null &&
          a.role !== null &&
          (a.role.kind === "store" || a.bodySha256 !== null),
      );
    const journal: Journal = {
      version: 1,
      runId: step.runId,
      stepId: step.stepId,
      stepAttempt: step.attempt,
      next,
      chunkId,
      cursorSha256,
      startedAt,
      closedAt,
      complete,
      attempts,
      cacheHits: capture.cacheHits,
    };
    try {
      await outside(() => ports.retain(journal));
      if (complete)
        receipt = {
          day: new Date(startedAt).toISOString().slice(0, 10),
          chunkId,
          sha256: wireHash(JSON.stringify(journal)),
        };
    } catch {
      console.error(
        "Chesterfield physical journal retention failed for chunk " +
          chunkId +
          ". Its daily comparison is incomplete.",
      );
    }
  }
  return { value, receipt };
}
export function catalogRead(
  url: string,
  key: string,
  body?: string,
): NativeRead | undefined {
  if (!active.getStore()) return;
  return {
    url,
    role: { kind: "catalog", key, requestBodySha256: wireHash(body ?? "") },
    sends: [],
  };
}
export function catalogDonor(
  yard: ChesterfieldYardName | undefined,
  stock: string | undefined,
  url: string,
) {
  const capture = active.getStore();
  if (!capture) return null;
  if (!yard || !stock) {
    capture.fail();
    return null;
  }
  return capture.donor(yard, stock, url);
}
export function photoRead(
  url: string,
  donor: PhotoDonor | null,
  hop: number,
  redirectFrom: string | null,
): NativeRead | undefined {
  if (!donor || (hop > 0 && !redirectFrom)) return;
  return {
    url,
    sends: [],
    role: {
      kind: "photo",
      key: JSON.stringify(["photo", donor.yard, donor.stock, hop]),
      donor,
      redirectFrom,
    },
  };
}
export function recordNative(read: NativeRead | undefined, payload: Payload) {
  return active.getStore()?.record(read, payload) ?? null;
}
export function observeFetch<T>(read: NativeRead | undefined, work: () => T) {
  return read ? observeRequest(read, work) : work();
}
export function photoStoreOperation<T>(work: () => T) {
  return active.getStore()
    ? observeRequest({ role: { kind: "store" } }, work)
    : work();
}
export function recordCached(donor: PhotoDonor | null, hash: string) {
  if (donor) active.getStore()?.cacheHits.push({ ...donor, hash });
}
