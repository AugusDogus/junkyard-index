import { expect, test } from "bun:test";
import { TestClock } from "effect/testing";
import { Effect, Redacted } from "effect";
import { readBristolLogWindow } from "./bristol-vercel-observation.ts";

const observed = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.andThen(TestClock.setTime(Date.parse("2026-12-02T01:00:00Z")), effect).pipe(
      Effect.provide(TestClock.layer()),
    ),
  );

const source = {
  team: "team_fixture",
  project: "prj_fixture",
  token: Redacted.make("fixture-only"),
};

const id = "00000000-0000-4000-8000-000000000001";
const message = `Crawl evidence delivery failed for alshned, report ${id} (write failed).`;

const row = {
  projectId: source.project,
  environment: "production",
  message,
  truncated: false,
  timestamp: "2026-11-30T09:00:00.100Z",
};

const last = { events: [row], pagination: { hasMore: false, nextCursor: null } };

test("reads a fixed historical second from one Vercel project and reconciles repeated failures", async () => {
  const requests: Request[] = [];

  const result = await observed(
    readBristolLogWindow("probe", source, async (request) => {
      requests.push(request);

      const data =
        requests.length === 1
          ? { ...last, pagination: { hasMore: true, nextCursor: "second" } }
          : last;

      return Response.json(data);
    }),
  );

  expect(result).toEqual({ pages: 2, failedReportIds: [id] });

  for (const request of requests) {
    expect(request.url).toBe("https://api.vercel.com/v1/observability/events?teamId=team_fixture");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe("Bearer fixture-only");
    const body = await request.text();
    expect(body).toContain('"projectIds":["prj_fixture"]');
    expect(body).toContain("2026-11-30T09:00:01.000Z");
    expect(body).not.toContain('"requestId"');
  }
});

test("never interprets a denied, incomplete, cross-project or malformed log read as zero failures", async () => {
  const cases = [
    () => new Response(null, { status: 403 }),
    () => new Response(null, { status: 401 }),
    () => Response.json({ ...last, meta: { excludedIntervals: [{ start: "a", end: "b" }] } }),
    () => Response.json({ ...last, events: [{ ...row, projectId: "prj_elsewhere" }] }),
    () => Response.json({ ...last, events: [{ ...row, environment: "preview" }] }),
    () => Response.json({ ...last, events: [{ ...row, truncated: true }] }),
    () => Response.json({ ...last, events: [{ ...row, timestamp: "2026-11-30T08:59:59.000Z" }] }),
    () =>
      Response.json({
        ...last,
        events: [{ ...row, message: "Crawl evidence delivery failed for alshned, missing" }],
      }),
    () => Response.json({ ...last, pagination: { hasMore: true, nextCursor: null } }),
    () => Response.json({ ...last, pagination: { hasMore: true, nextCursor: "repeated" } }),
    () => new Response("a".repeat(1024 * 1024 + 1)),
  ];

  for (const read of cases)
    expect(
      await observed(Effect.isFailure(readBristolLogWindow("probe", source, async () => read()))),
    ).toBe(true);
});
