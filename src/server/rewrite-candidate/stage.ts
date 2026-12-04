import { z } from "zod/v4";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { boundedBody } from "../rewrite-receipts/http";
import { DIGEST } from "../rewrite-receipts/receipt";
import { windowStartSchema } from "../rewrite-receipts/window";
import type {
  CandidateCommand,
  CandidateRequest,
  NewestReplay,
} from "./request";

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const api =
  /^https:\/\/junkyard-index-rewrite-api-parallel-[a-z0-9]+\.augusdogus\.workers\.dev$/;
export const REPLY_BYTES = 128 * 1024;
const hit = z.object({
  objectID: z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/),
  source: z.enum(INGESTION_SOURCES),
});
const measured = z.object({
  nbHits: z.int().nonnegative(),
  hits: z
    .array(hit)
    .max(1000)
    .refine((h) => new Set(h.map((x) => x.objectID)).size === h.length),
});
export const replySchema = z.strictObject({
  version: z.literal(1),
  windowStart: windowStartSchema,
  index: z.int().min(0).max(47),
  buyerSha256: z.string().regex(DIGEST),
  slot: z.int().min(0).max(15),
  challenge: z.string().regex(DIGEST),
  requestSha256: z.string().regex(DIGEST),
  workerVersion: z.string().regex(uuid),
  startedAt: z.int().nonnegative(),
  finishedAt: z.int().nonnegative(),
  result: z.strictObject({
    nbHits: measured.shape.nbHits,
    hits: measured.shape.hits,
    elapsedMs: z.int().nonnegative(),
  }),
});
export type Reply = z.infer<typeof replySchema>;
export type Stage = {
  version: string;
  newestReplay: NewestReplay;
  search: (
    req: CandidateRequest,
    signal: AbortSignal,
  ) => Promise<Reply["result"]>;
};
type Send = (url: URL, options: RequestInit) => Promise<Response>;

function newestReplay(version: string, verifiedVersion?: string): NewestReplay {
  // These observer pins used the v1 primary-order projection.
  if (
    version === "d4ca41e0-0adf-48ff-978b-e01bee7105b6" ||
    version === "8ffd47db-5177-4349-8ffa-547381e6416f"
  )
    return "legacy-primary";
  // This general-serving Worker also predates support for sort.
  if (version === "7bad01e2-7251-42cd-b133-385ee9fb6daf") return "unsupported";
  return version === verifiedVersion ? "newest" : "unsupported";
}

export function pinnedStage(
  origin: string | undefined,
  version: string | undefined,
  bearer: string | undefined,
  {
    verifiedNewestVersion,
    send = fetch,
  }: { verifiedNewestVersion?: string; send?: Send } = {},
): Stage {
  if (
    !origin ||
    !api.test(origin) ||
    !version ||
    !uuid.test(version) ||
    !bearer ||
    !DIGEST.test(bearer)
  )
    throw Error("Candidate Worker pin or credential is missing.");
  const preview =
    "https://" + version.slice(0, 8) + "-" + new URL(origin).hostname;
  return {
    version,
    newestReplay: newestReplay(version, verifiedNewestVersion),
    search: async (req, signal) => {
      const hidden = req.hidden.length > 0;
      const url = new URL(
        hidden ? "/internal/buyer-search" : "/internal/search",
        preview,
      );
      const body = hidden
        ? {
            access: { tier: "full", hiddenSources: req.hidden },
            spec: req.spec,
          }
        : req.spec;
      const started = performance.now();
      const response = await send(url, {
        method: "POST",
        redirect: "error",
        signal,
        cache: "no-store",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          "cache-control": "no-store",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw Error("Pinned stage search failed.");
      const bytes = await boundedBody(response, 8 * 1024 * 1024);
      if (!bytes) throw Error("Stage response exceeded the measurement bound.");
      const result = measured.parse(JSON.parse(bytes.toString("utf8")));
      if (result.hits.length > Math.min(req.spec.hitsPerPage, result.nbHits))
        throw Error("Stage returned inconsistent page cardinality.");
      return { ...result, elapsedMs: Math.round(performance.now() - started) };
    },
  };
}

export function envelope(
  c: CandidateCommand,
  version: string,
  startedAt: number,
  finishedAt: number,
  result: Reply["result"],
): Reply {
  return {
    version: 1,
    windowStart: c.windowStart,
    index: c.index,
    buyerSha256: c.buyerSha256,
    slot: c.slot,
    challenge: c.challenge,
    requestSha256: c.requestSha256,
    workerVersion: version,
    startedAt,
    finishedAt,
    result,
  };
}
