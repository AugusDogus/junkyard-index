import { z } from "zod/v4";
import { fixedToken } from "./rewrite-observation-auth";
import { boundedText } from "./search-hour-transfer";

export const bristolLogPath = "/api/internal/rewrite/bristol/v1/log-access";
const start = "2026-11-30T09:00:00.000Z",
  end = "2026-11-30T09:00:01.000Z";
const expires = Date.parse("2026-12-02T01:20:00Z");
// The verified workload and historical query must address the same project.
export const bristolProject = "prj_GDydBUwufnOWA5Jh8s4cGrUjcLhE";
export const bristolTeam = "team_chGtHrLCr1eN8bDITt196H6s";
const page = z.object({
  events: z
    .array(
      z.object({
        projectId: z.literal(bristolProject),
        environment: z.literal("production"),
        timestamp: z.iso.datetime(),
        truncated: z.literal(false),
        message: z.string(),
      }),
    )
    .max(1),
  pagination: z.object({ hasMore: z.literal(false), nextCursor: z.null() }),
  meta: z
    .object({ excludedIntervals: z.array(z.unknown()).max(0).optional() })
    .optional(),
});
const headers = {
  "cache-control": "private, no-store",
  "vercel-cdn-cache-control": "no-store",
  "cdn-cache-control": "no-store",
  "x-content-type-options": "nosniff",
};
type Probe = {
  verifier?: string;
  production: boolean;
  now: () => number;
  token: () => Promise<string>;
  send: (request: Request) => Promise<Response>;
};

export async function probeBristolLogs(request: Request, probe: Probe) {
  const url = new URL(request.url);
  if (
    !probe.production ||
    !fixedToken(request, probe.verifier) ||
    url.pathname !== bristolLogPath
  )
    return new Response(null, { status: 404, headers });
  if (
    request.method !== "POST" ||
    url.search ||
    (request.headers.has("content-length") &&
      request.headers.get("content-length") !== "0")
  )
    return new Response(null, { status: 400, headers });
  // The Next.js Node adapter can represent an empty POST as a stream.
  if (request.body) {
    try {
      await boundedText(request.body, 0);
    } catch {
      return new Response(null, { status: 400, headers });
    }
  }
  const now = probe.now();
  if (now < Date.parse(end))
    return new Response(null, { status: 409, headers });
  if (now >= expires) return new Response(null, { status: 410, headers });
  let token: string;
  try {
    token = await probe.token();
  } catch {
    return Response.json(
      { result: "unverified-workload" },
      { status: 503, headers },
    );
  }
  if (probe.now() >= expires)
    return new Response(null, { status: 410, headers });
  try {
    const upstream = await probe.send(
      new Request(
        "https://api.vercel.com/v1/observability/events?teamId=" + bristolTeam,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(12000),
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
            "x-vercel-observability-query-reason": "cli/logs-runtime",
          },
          body: JSON.stringify({
            event: "vercel.log",
            scope: { ownerId: bristolTeam, projectIds: [bristolProject] },
            timeRange: { start, end },
            filter:
              '(environment:"production") AND (evidence AND delivery AND failed AND alshned)',
            select: ["projectId", "environment", "message", "truncated"],
            order: "desc",
            limit: 1,
          }),
        },
      ),
    );
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return Response.json(
        {
          result:
            upstream.status === 401 || upstream.status === 403
              ? "upstream-denied"
              : "upstream-error",
          upstreamStatus: upstream.status,
        },
        { status: 502, headers },
      );
    }
    const parsed = page.parse(
      JSON.parse(await boundedText(upstream.body, 64 * 1024)),
    );
    if (
      parsed.events.some(
        (e) =>
          Date.parse(e.timestamp) < Date.parse(start) ||
          Date.parse(e.timestamp) >= Date.parse(end),
      )
    )
      return Response.json(
        { result: "incomplete-read" },
        { status: 502, headers },
      );
    if (probe.now() >= expires)
      return new Response(null, { status: 410, headers });
    return Response.json(
      {
        result: "read-authorized",
        verifiedPages: 1,
        matchedRows: parsed.events.length,
      },
      { headers },
    );
  } catch {
    return Response.json(
      { result: "incomplete-read" },
      { status: 502, headers },
    );
  }
}
