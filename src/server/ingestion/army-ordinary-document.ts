import { createHash } from "node:crypto";
import type { CrawlBudget } from "./crawl-permit";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import { crawlTraffic } from "./crawl-traffic";
import { readIPullUPullResponseText } from "./ipullupull-response-text";

export type ArmyDemand = { day: string; runId: string };
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export function armyDailyAttemptId(day: string) {
  const key = hash("army/v1/" + day);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

function dispatchTime(value: string | null, day: string) {
  const ms = Number(value);
  const start = Date.parse(day + "T00:00:00Z");
  if (
    !value ||
    String(ms) !== value ||
    !Number.isSafeInteger(ms) ||
    ms < start ||
    ms >= start + 86_400_000
  )
    throw Error(
      "Army dispatch time is outside the selected UTC day. Hold its checkpoint.",
    );
  return ms;
}

export async function readArmyOrdinaryDocument(
  budget: CrawlBudget,
  demand: ArmyDemand,
  operation: "ordinary" | "recover" | "scheduled",
) {
  const path = operation === "scheduled" ? "recover" : operation;
  const signal = AbortSignal.timeout(35_000);
  const response = await crawlTraffic.exit(() =>
    fetch(budget.origin + "/v1/vercel/army/" + path, {
      method: "POST",
      body: JSON.stringify(demand),
      headers: {
        authorization: "Bearer " + budget.key,
        "content-type": "application/json",
      },
      cache: "no-store",
      redirect: "error",
      signal,
    }),
  );
  const attemptId = armyDailyAttemptId(demand.day);
  try {
    if (operation === "scheduled" && response.status === 409)
      throw new ProviderNotReadyDeferred({
        provider: "Army scheduled catalog",
        detail:
          "The original Worker catalog is not available for " +
          demand.day +
          ". Inspect the native Workflow if this persists.",
      });
    if (
      response.status !== 200 ||
      response.headers.get("x-army-run") !== demand.runId ||
      response.headers.get("x-army-attempt") !== attemptId ||
      response.headers.get("x-army-day") !== demand.day ||
      response.headers.has("content-range") ||
      response.headers.get("content-type")?.split(";")[0] !== "text/html"
    )
      throw Error(
        `Army ${operation} returned HTTP ${response.status} without a matching catalog. Inspect the original Worker attempt before resuming.`,
      );
    const sentAt = dispatchTime(
      response.headers.get("x-army-sent-at"),
      demand.day,
    );
    const receivedAt = dispatchTime(
      response.headers.get("x-army-received-at"),
      demand.day,
    );
    const finishedAt = dispatchTime(
      response.headers.get("x-army-finished-at"),
      demand.day,
    );
    if (sentAt > receivedAt || receivedAt > finishedAt)
      throw Error("Army dispatch times are out of order. Hold its checkpoint.");
    const sha256 = response.headers.get("x-army-sha256");
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256))
      throw Error(
        "Army Worker response is missing the native catalog digest. Hold its checkpoint.",
      );
    let length = 0;
    const html = await readIPullUPullResponseText(
      response,
      "Army Worker catalog",
      signal,
      4 * 1024 * 1024,
      undefined,
      (raw) => {
        if (hash(raw) !== sha256)
          throw Error(
            "Army Worker body differs from its stored digest. Hold its checkpoint.",
          );
        length = raw.byteLength;
      },
    );
    return {
      html,
      receipt: {
        attemptId,
        sentAt,
        receivedAt,
        finishedAt,
        sha256,
        bytes: length,
      },
    };
  } finally {
    await response.body?.cancel();
  }
}
