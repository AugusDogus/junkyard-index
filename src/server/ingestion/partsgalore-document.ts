import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { CrawlBudget } from "./crawl-permit";
import { crawlTraffic } from "./crawl-traffic";
import { readBoundedResponseText } from "./ipullupull-response-text";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";

export async function readPartsGaloreDocument(
  budget: CrawlBudget,
  demand: { day: string; runId: string },
) {
  const signal = AbortSignal.timeout(30_000);
  const response = await crawlTraffic.exit(() =>
    fetch(budget.origin + "/v1/vercel/partsgalore/recover", {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        authorization: "Bearer " + budget.key,
        "content-type": "application/json",
      },
      body: JSON.stringify(demand),
    }),
  );
  try {
    if (response.status === 409)
      throw new ProviderNotReadyDeferred({
        provider: "Parts Galore scheduled catalog",
        detail:
          "The Worker has no verified catalog for " +
          demand.day +
          ". Inspect the original dispatch before resuming.",
      });
    const h = response.headers;
    const attemptId = h.get("x-partsgalore-attempt");
    const sha256 = h.get("x-partsgalore-sha256");
    const admittedAt = h.get("x-partsgalore-admitted-at");
    const finishedAt = h.get("x-partsgalore-finished-at");
    if (
      response.status !== 200 ||
      h.get("content-type") !== "application/octet-stream" ||
      h.has("content-range") ||
      h.get("x-partsgalore-day") !== demand.day ||
      h.get("x-partsgalore-run") !== demand.runId ||
      !attemptId ||
      !z.uuidv4().safeParse(attemptId).success ||
      !sha256 ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !admittedAt ||
      !finishedAt ||
      !z.iso.datetime().safeParse(admittedAt).success ||
      !z.iso.datetime().safeParse(finishedAt).success ||
      admittedAt.slice(0, 10) !== demand.day ||
      Date.parse(finishedAt) < Date.parse(admittedAt)
    )
      throw Error(
        "Parts Galore returned no matching completed receipt for the scheduled run. Inspect its enrolled attempt.",
      );
    let bytes = 0;
    const html = await readBoundedResponseText(
      response,
      "Parts Galore Worker catalog",
      signal,
      5_000_000,
      "utf-8-fatal",
      undefined,
      (raw) => {
        if (
          !raw.length ||
          createHash("sha256").update(raw).digest("hex") !== sha256
        )
          throw Error(
            "Parts Galore catalog differs from its sealed digest. Hold its checkpoint.",
          );
        bytes = raw.length;
      },
    );
    return {
      html,
      receipt: { attemptId, admittedAt, finishedAt, sha256, bytes },
    };
  } finally {
    await response.body?.cancel();
  }
}
