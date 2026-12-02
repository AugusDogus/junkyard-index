import { createHash } from "node:crypto";
import type { CrawlBudget } from "./crawl-permit";
import { crawlTraffic } from "./crawl-traffic";

const sha256 = (body: string | Uint8Array) =>
  createHash("sha256").update(body).digest("hex");

type SourceRequest = {
  source: "row52" | "hollanderstores";
  runId: string;
  day: string;
  attemptId: string;
  target: string;
  logicalKeySha256: string;
  localYards: readonly string[];
  wire: { method: "GET" } | { method: "POST"; body: string | Uint8Array };
};
type NativeReceipt =
  | { kind: "admitted" }
  | {
      kind: "observed";
      sentAt: number;
      receivedAt: number;
      finishedAt: number;
    };

// The caller supplies bytes from its one ordinary response. The archive
// request goes to the configured authority and cannot follow a redirect.
export async function uploadNativeDocument(
  budget: CrawlBudget,
  request: SourceRequest,
  response: { status: number; contentType: string; bytes: Uint8Array },
  receipt: NativeReceipt,
) {
  const sha = sha256(response.bytes);
  const target = new URL(request.target).href;
  const operation = receipt.kind === "observed" ? "observed" : "document";
  const upload = await crawlTraffic.exit(() =>
    fetch(
      budget.origin +
        "/v1/vercel/" +
        request.source +
        "/attempt/" +
        request.attemptId +
        "/" +
        operation,
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: "Bearer " + budget.key,
          "content-type": response.contentType,
          "x-native-method": request.wire.method,
          "x-native-status": String(response.status),
          "x-native-day": request.day,
          "x-native-run": request.runId,
          "x-native-logical-sha256": request.logicalKeySha256,
          "x-native-request-sha256": sha256(
            request.wire.method === "GET" ? "" : request.wire.body,
          ),
          "x-native-target": target,
          "x-native-target-sha256": sha256(target),
          "x-native-yards": [...request.localYards].sort().join(","),
          "x-native-sha256": sha,
          ...(receipt.kind === "observed" && {
            "x-native-sent-at": String(receipt.sentAt),
            "x-native-received-at": String(receipt.receivedAt),
            "x-native-finished-at": String(receipt.finishedAt),
          }),
        },
        body: new Uint8Array(response.bytes),
      },
    ),
  );
  await upload.body?.cancel();
  if (upload.status !== 204 || upload.headers.get("etag") !== '"' + sha + '"')
    throw new Error(
      "The native archive did not confirm the response digest for attempt " +
        request.attemptId +
        ".",
    );
  return sha;
}
