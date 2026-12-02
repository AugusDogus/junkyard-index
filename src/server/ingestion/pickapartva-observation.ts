import { createHash, randomUUID } from "node:crypto";
import { crawlTraffic, fetchCrawlDocument } from "./crawl-traffic";
import { observeNativeSocket } from "./native-socket-observation";
import type {
  PickapartvaCursor,
  PickapartvaNativeRequest,
} from "./pickapartva-cursor";
import {
  pickapartvaPageUrl,
  pickapartvaSearchTarget,
  PICKAPARTVA_YARD_CODES,
} from "./pickapartva-yard-metadata";

const sha256 = (input: Uint8Array | string) =>
  createHash("sha256").update(input).digest("hex");

function documentDigest(documents: readonly PickapartvaNativeRequest[]) {
  return sha256(
    JSON.stringify(
      documents.map((row) => [
        row.attemptId,
        row.url,
        row.logicalKeySha256,
        row.sha256,
        row.bytes,
      ]),
    ),
  );
}

type Observed = {
  receipt: PickapartvaNativeRequest;
  body: Uint8Array;
  localYards: readonly string[];
  sentAt: number;
  receivedAt: number;
  finishedAt: number;
};

type Archive = {
  origin: string;
  key: string;
  runId: string;
};

async function upload(archive: Archive, value: Observed) {
  const { receipt, body, localYards, sentAt, receivedAt, finishedAt } = value;
  const response = await crawlTraffic.exit(() =>
    fetch(
      archive.origin +
        "/v1/vercel/pickapartva/attempt/" +
        receipt.attemptId +
        "/observed",
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: {
          authorization: "Bearer " + archive.key,
          "content-type": "text/html",
          "x-native-method": "GET",
          "x-native-status": "200",
          "x-native-day": new Date(sentAt).toISOString().slice(0, 10),
          "x-native-run": archive.runId,
          "x-native-logical-sha256": receipt.logicalKeySha256,
          "x-native-request-sha256": sha256(""),
          "x-native-target": receipt.url,
          "x-native-target-sha256": sha256(receipt.url),
          "x-native-yards": localYards.join(","),
          "x-native-sha256": receipt.sha256,
          "x-native-sent-at": String(sentAt),
          "x-native-received-at": String(receivedAt),
          "x-native-finished-at": String(finishedAt),
        },
        signal: AbortSignal.timeout(2500),
        body: new Uint8Array(body),
      },
    ),
  );

  await response.body?.cancel();

  return (
    response.status === 204 &&
    response.headers.get("etag") === '"' + receipt.sha256 + '"'
  );
}

export type PickapartvaCapture = ReturnType<typeof createPickapartvaCapture>;

export function createPickapartvaCapture(
  archive: Archive,
  previous: readonly PickapartvaNativeRequest[],
) {
  const observations: Observed[] = [];
  const archiveDeadline = Date.now() + 280_000;
  let totalBytes = 0;
  let unavailable = false;

  return {
    observe(url: string) {
      let trace: ReturnType<typeof observeNativeSocket>["trace"] | undefined;
      let eligible = false;
      const target = pickapartvaSearchTarget(url);
      const yards =
        target && target.id !== "ANY" ? [target.id] : PICKAPARTVA_YARD_CODES;

      return {
        async dispatch(input: string, init: RequestInit, yard?: string) {
          const request = observeNativeSocket(input, "GET", () =>
            fetchCrawlDocument(input, init, yard),
          );
          trace = request.trace;
          const response = await request.result;
          eligible =
            input === url &&
            (target !== null || pickapartvaPageUrl(url) === url) &&
            response.url === url &&
            response.status === 200 &&
            response.headers.get("cf-mitigated")?.toLowerCase() !== "challenge";

          return response;
        },
        received(body: Uint8Array) {
          if (unavailable) return;
          totalBytes += body.byteLength;

          if (
            !eligible ||
            !trace ||
            trace.sends !== 1 ||
            trace.status !== 200 ||
            trace.sentAt === undefined ||
            trace.receivedAt === undefined ||
            trace.finishedAt === undefined ||
            observations.length + previous.length >= 256 ||
            totalBytes > 32 * 1024 * 1024
          ) {
            unavailable = true;
            observations.length = 0;
            return;
          }

          const ordinal = previous.length + observations.length;

          observations.push({
            receipt: {
              attemptId: randomUUID(),
              url,
              logicalKeySha256: sha256(
                JSON.stringify(["pickapartva/v1", archive.runId, ordinal, url]),
              ),
              sha256: sha256(body),
              bytes: body.byteLength,
            },
            body,
            localYards: yards,
            sentAt: trace.sentAt,
            receivedAt: trace.receivedAt,
            finishedAt: trace.finishedAt,
          });
        },
      };
    },

    async close(cursor: PickapartvaCursor): Promise<PickapartvaCursor> {
      if (unavailable || !observations.length || cursor.phase === "start")
        return cursor;

      // Upload outside the host lease. The suppliers see the same dispatches
      // even if the private archive is slow or unavailable.
      for (let offset = 0; offset < observations.length; offset += 6) {
        if (Date.now() + 2500 > archiveDeadline) return cursor;
        const results = await Promise.allSettled(
          observations
            .slice(offset, offset + 6)
            .map((entry) => upload(archive, entry)),
        );

        if (
          results.some((entry) => entry.status === "rejected" || !entry.value)
        ) {
          console.warn(
            "Pick-A-Part VA response custody could not be completed. The ordinary crawl is preserved and the parallel day remains uncredited.",
          );
          return cursor;
        }
      }

      const documents = [
        ...previous,
        ...observations.map((entry) => entry.receipt),
      ];
      const documentSha256 = documentDigest(documents);

      return { ...cursor, nativeEvidence: { documents, documentSha256 } };
    },
  };
}

export function pickapartvaCaptureEnabled() {
  return (
    process.env.VERCEL === "1" &&
    process.env.VERCEL_ENV === "production" &&
    process.env.PICKAPARTVA_PASSIVE_CAPTURE === "true"
  );
}

export function configuredPickapartvaCapture(
  runId: string | undefined,
  cursor: PickapartvaCursor,
) {
  if (!pickapartvaCaptureEnabled()) return undefined;
  const origin = process.env.CRAWL_BUDGET_ORIGIN;
  const key = process.env.CRAWL_BUDGET_VERCEL_KEY;

  if (
    !runId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      runId,
    ) ||
    !origin ||
    !/^https:\/\/junkyard-index-rewrite-crawlbu[a-z0-9-]+\.augusdogus\.workers\.dev$/.test(
      origin,
    ) ||
    !key ||
    !/^[a-f0-9]{64}$/.test(key)
  ) {
    console.warn(
      "Pick-A-Part VA passive capture credentials are unavailable. The ordinary crawl is continuing.",
    );
    return undefined;
  }

  if (cursor.phase === "start")
    return createPickapartvaCapture({ origin, key, runId }, []);

  const evidence = cursor.nativeEvidence;

  return evidence &&
    documentDigest(evidence.documents) === evidence.documentSha256
    ? createPickapartvaCapture({ origin, key, runId }, evidence.documents)
    : undefined;
}
