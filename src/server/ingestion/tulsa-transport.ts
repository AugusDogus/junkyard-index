import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { BristolRun as OrdinaryRun, BristolUuid } from "./bristol-run";
import { verifiedBytes } from "./verified-observation";
import { crawlTraffic } from "./crawl-traffic";
import type { CrawlBudget } from "./crawl-permit";
import {
  CHASENCARS_CATALOG,
  CHASENCARS_OWNER,
  CHASENCARS_YARD_URL,
} from "./chasencars-yard-metadata";

export const TulsaTransport = OrdinaryRun.extend({
  mode: z.enum(["fallback", "paired"]),
});
export type TulsaTransport = z.infer<typeof TulsaTransport>;
export function tulsaMode() {
  const v = process.env.TULSA_CRAWL_MODE;
  return v === undefined ? undefined : TulsaTransport.shape.mode.parse(v);
}

export function boundTulsaTransport(
  ordinal: number,
  saved: TulsaTransport | undefined,
  run: OrdinaryRun | undefined,
) {
  const mode = tulsaMode();
  if (!mode && !saved) return undefined;
  if (
    !mode ||
    !run ||
    ((ordinal > 0 || saved) &&
      (saved?.mode !== mode ||
        saved.day !== run.day ||
        saved.runId !== run.runId))
  )
    throw Error(
      "Tulsa transport differs from the durable run, day or checkpoint. Resume the original run.",
    );
  return TulsaTransport.parse({ ...run, mode });
}

export const tulsaKey = (day: string, ordinal: number) =>
  createHash("sha256")
    .update(JSON.stringify(["chasencars", "tulsa", day, ordinal]))
    .digest("hex");
export const tulsaControlUrls = [
  CHASENCARS_OWNER,
  CHASENCARS_YARD_URL,
  CHASENCARS_CATALOG,
  CHASENCARS_CATALOG,
  CHASENCARS_YARD_URL,
  CHASENCARS_OWNER,
];
export async function readTulsaObservation(
  budget: CrawlBudget,
  run: OrdinaryRun,
  ordinal: number,
  url: string,
  signal: AbortSignal,
) {
  OrdinaryRun.parse(run);
  if (!Number.isInteger(ordinal) || tulsaControlUrls[ordinal] !== url)
    throw new Error("Tulsa control differs from its checkpoint ordinal.");
  const body = JSON.stringify({
    runId: run.runId,
    demand: { day: run.day, ordinal, url },
  });
  for (;;) {
    signal.throwIfAborted();
    const res = await crawlTraffic.exit(() =>
      fetch(budget.origin + "/v1/vercel/tulsa/document", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: {
          authorization: "Bearer " + budget.key,
          "content-type": "application/json",
          "accept-encoding": "identity",
        },
        signal,
        body,
      }),
    );
    if (res.status === 202) {
      await res.body?.cancel();
      await delay(500, undefined, { signal });
      continue;
    }
    const h = res.headers,
      size = h.get("content-length"),
      hash = h.get("x-tulsa-sha256");
    if (
      res.status !== 200 ||
      res.redirected ||
      h.has("content-range") ||
      h.has("content-encoding") ||
      h.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "text/html" ||
      h.get("x-tulsa-day") !== run.day ||
      h.get("x-tulsa-run") !== run.runId ||
      h.get("x-tulsa-url") !== url ||
      h.get("x-tulsa-ordinal") !== String(ordinal) ||
      !BristolUuid.safeParse(h.get("x-tulsa-attempt")).success ||
      !size ||
      !/^[1-9]\d{0,6}$/.test(size) ||
      Number(size) > 2097152 ||
      !hash ||
      !/^[a-f0-9]{64}$/.test(hash)
    ) {
      await res.body?.cancel();
      throw Error(
        "Tulsa paired response disagrees with its native control or run (HTTP " +
          res.status +
          "). Inspect the existing slot.",
      );
    }
    return verifiedBytes("Tulsa", res, Number(size), hash, signal);
  }
}
