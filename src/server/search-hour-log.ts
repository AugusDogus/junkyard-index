import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { SHADOW_DURATION, SHADOW_RETENTION } from "~/lib/search-shadow-window";
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import {
  decodeWire,
  requestBatch,
  physicalPage,
  wireShape,
} from "~/lib/search-shadow-page";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
const firstVin =
  /^\s*\{\s*"results"\s*:\s*\[\s*\{\s*"hits"\s*:\s*\[\s*\{\s*"vin"\s*:\s*"([A-HJ-NPR-Z0-9]{17})"\s*[,}]/u;
const entry = z.object({
  timestamp: z.iso.datetime(),
  sha1: z.string().min(1).max(128),
  method: z.string(),
  answer_code: z.string(),
  url: z.string(),
  query_body: z.string(),
  answer: z.string(),
  inner_queries: z.array(z.unknown()).optional(),
  query_nb_hits: z.string().optional(),
  exhaustive_nb_hits: z.boolean().optional(),
});
const logPage = z.object({ logs: z.array(entry).max(1000) });
const requests = z.object({
  requests: requestBatch.shape.requests.element.array(),
});
const answers = z.object({ results: z.array(z.unknown()) });
const source = z.enum(INGESTION_SOURCES);
export const BUYER_WINDOW_START = FIRST_SEARCH_WINDOW;
export const BUYER_HOUR = 3600000;
export const windowEnd = (start: SearchWindowStart) => start + SHADOW_DURATION;
export const windowExpiry = (start: SearchWindowStart) =>
  windowEnd(start) + SHADOW_RETENTION;
export const BUYER_WINDOW_END = windowEnd(FIRST_SEARCH_WINDOW);
export const BUYER_EXPIRY = windowExpiry(FIRST_SEARCH_WINDOW);
export function buyerBounds(
  index: number,
  windowStart: SearchWindowStart = FIRST_SEARCH_WINDOW,
) {
  const closedAt = windowStart + (index + 1) * BUYER_HOUR;
  return {
    from: closedAt - BUYER_HOUR - 601000,
    to: closedAt + 601000,
    eligible: closedAt + 720000,
  };
}
function json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
function reviewed(input: ReturnType<typeof decodeWire>) {
  if (!input || input.type === "facet" || input.hitsPerPage === 0) return null;
  const { filters, ...rest } = input;
  if (filters === undefined) {
    const parsed = wireShape.safeParse(rest);
    return parsed.success ? parsed.data : null;
  }
  if (typeof filters !== "string") return null;
  const parts = filters.split(" AND ");
  while (parts.length) {
    const tail = parts.at(-1),
      id = tail && /^NOT source:"([a-z0-9]+)"$/.exec(tail)?.[1];
    if (!source.safeParse(id).success) break;
    parts.pop();
  }
  const own = parts.join(" AND ");
  if (!wireShape.safeParse(own ? { ...rest, filters: own } : rest).success)
    return null;
  return { ...rest, filters };
}
function redact(row: z.infer<typeof entry>): z.infer<typeof retained> {
  const multi =
    row.method === "POST" &&
    row.answer_code === "200" &&
    new URL(row.url, "https://algolia.invalid").pathname ===
      "/1/indexes/*/queries";
  const meta: Pick<
    z.infer<typeof retained>,
    "timestamp" | "signature" | "method" | "pathname" | "status"
  > = {
    timestamp: new Date(row.timestamp).toISOString(),
    signature: createHash("sha256").update(row.sha1).digest("hex"),
    method: multi ? "POST" : "OTHER",
    pathname: multi ? "/1/indexes/*/queries" : "/other",
    status: multi ? "200" : "other",
  };
  if (!multi) return { ...meta, requestBody: "", responseBody: "" };
  const req = requests.safeParse(json(row.query_body));
  const decoded = req.success ? req.data.requests.map(decodeWire) : null;
  const panel =
    decoded && decoded.every((v) => v !== null) ? decoded.map(reviewed) : null;
  const ans = answers.safeParse(json(row.answer));
  if (
    (req.success && req.data.requests.length > 64) ||
    (ans.success && ans.data.results.length > 64)
  )
    throw Error("Algolia batch exceeds the evidence schema");
  const clipped = firstVin.exec(row.answer)?.[1];
  return {
    ...meta,
    observedSubqueryCount: row.inner_queries?.length,
    requestExhaustiveNbHits: row.exhaustive_nb_hits,
    requestHitCount:
      row.query_nb_hits && /^\d{1,10}$/.test(row.query_nb_hits)
        ? row.query_nb_hits
        : undefined,
    requestBody: panel
      ? JSON.stringify({
          requests: panel.map((r) => r ?? { indexName: "omitted" }),
        })
      : "",
    responseBody: ans.success
      ? JSON.stringify({
          results: ans.data.results.map((v, i) => {
            if (!panel?.[i]) return {};
            const p = physicalPage.safeParse(v);
            return p.success ? p.data : {};
          }),
        })
      : clipped
        ? '{"results":[{"hits":[{"vin":' + JSON.stringify(clipped) + ","
        : "",
  };
}
export function projectLogPage(
  value: unknown,
  index: number,
  capturedAt: number,
  windowStart: SearchWindowStart = FIRST_SEARCH_WINDOW,
) {
  const { from, to } = buyerBounds(index, windowStart);
  const { logs } = logPage.parse(value);
  const within = [];
  let lower: ReturnType<typeof redact> | null = null,
    upper: ReturnType<typeof redact> | null = null;
  for (const row of logs) {
    const t = Date.parse(row.timestamp);
    if (t > capturedAt) throw Error("Log timestamp exceeds capture time");
    if (t < from) {
      if (!lower || t > Date.parse(lower.timestamp)) lower = redact(row);
    } else if (t >= to) {
      if (!upper || t < Date.parse(upper.timestamp)) upper = redact(row);
    } else within.push(redact(row));
  }
  return { within, lower, upper, rows: logs.length };
}
export function finishLogSlice(
  index: number,
  pages: readonly ReturnType<typeof projectLogPage>[],
  capturedAt: number,
  windowStart: SearchWindowStart = FIRST_SEARCH_WINDOW,
) {
  const { from, to } = buyerBounds(index, windowStart);
  const lower = pages
    .flatMap((p) => (p.lower ? [p.lower] : []))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
  const upper = pages
    .flatMap((p) => (p.upper ? [p.upper] : []))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))[0];
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    capturedAt: new Date(capturedAt).toISOString(),
    physicalPages: pages.length,
    archivedRows: pages.reduce((n, p) => n + p.rows, 0),
    lowerBracket: lower?.timestamp ?? null,
    upperBracket: upper?.timestamp ?? null,
    pageLimitReached:
      pages.length === 3 && !lower && pages.at(-1)?.rows === 1000,
    logs: [
      ...pages.flatMap((p) => p.within),
      ...(lower ? [lower] : []),
      ...(upper ? [upper] : []),
    ],
  };
}
const retained = z.object({
  timestamp: z.iso.datetime(),
  signature: z.string().regex(/^[0-9a-f]{64}$/),
  method: z.enum(["POST", "OTHER"]),
  pathname: z.enum(["/1/indexes/*/queries", "/other"]),
  status: z.enum(["200", "other"]),
  requestBody: z.string(),
  responseBody: z.string(),
  observedSubqueryCount: z.number().int().nonnegative().optional(),
  requestExhaustiveNbHits: z.boolean().optional(),
  requestHitCount: z
    .string()
    .regex(/^\d{1,10}$/)
    .optional(),
});
const cachedPage = z.strictObject({
  capturedAt: z.number().int().nonnegative(),
  page: z.strictObject({
    within: z.array(retained).max(1000),
    lower: retained.nullable(),
    upper: retained.nullable(),
    rows: z.number().int().min(0).max(1000),
  }),
});
export const readProjectedPage = (text: string) =>
  cachedPage.parse(JSON.parse(text));
