import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  bristolLogPath,
  bristolProject,
  bristolTeam,
  probeBristolLogs,
} from "./bristol-log-access";

const token = "a".repeat(64),
  verifier = createHash("sha256").update(token).digest("hex");
const now = () => Date.parse("2026-12-01T00:00:00Z");
const request = (
  path = bristolLogPath,
  method = "POST",
  bearer = token,
  body?: string,
) =>
  new Request("https://example.test" + path, {
    method,
    headers: { authorization: "Bearer " + bearer },
    body,
  });
const probe = {
  verifier,
  production: true,
  now,
  token: async () => "synthetic-workload-token",
};
const row = {
  projectId: bristolProject,
  environment: "production",
  timestamp: "2026-11-30T09:00:00.100Z",
  truncated: false,
  message: "private fixture log",
};
const one = { events: [row], pagination: { hasMore: false, nextCursor: null } };

test("unavailable, unauthorized and expired probes read zero project credentials and logs", async () => {
  let calls = 0;
  const noIo = async () => {
    calls++;
    throw new Error("unexpected IO");
  };
  const deps = { ...probe, token: noIo, send: noIo };
  for (const [input, config, status] of [
    [request(), { ...deps, production: false }, 404],
    [request(), { ...deps, verifier: undefined }, 404],
    [request(bristolLogPath, "POST", "b".repeat(64)), deps, 404],
    [request(bristolLogPath + "/other"), deps, 404],
    [request(bristolLogPath + "?q=all"), deps, 400],
    [request(bristolLogPath, "GET"), deps, 400],
    [request(bristolLogPath, "POST", token, "{}"), deps, 400],
    [
      request(),
      { ...deps, now: () => Date.parse("2026-12-02T01:20:00Z") },
      410,
    ],
  ] as const)
    expect((await probeBristolLogs(input, config)).status).toBe(status);
  expect(calls).toBe(0);
});

test("the project log query is limited to a single fixed project, second, and result", async () => {
  for (const events of [[], [row]]) {
    const response = await probeBristolLogs(request(), {
      ...probe,
      send: async (r) => {
        expect(r.url).toBe(
          "https://api.vercel.com/v1/observability/events?teamId=" +
            bristolTeam,
        );
        expect(r.method).toBe("POST");
        expect(r.redirect).toBe("error");
        expect(r.headers.get("authorization")).toBe(
          "Bearer synthetic-workload-token",
        );
        expect(JSON.parse(await r.text())).toEqual({
          event: "vercel.log",
          scope: { ownerId: bristolTeam, projectIds: [bristolProject] },
          timeRange: {
            start: "2026-11-30T09:00:00.000Z",
            end: "2026-11-30T09:00:01.000Z",
          },
          filter:
            '(environment:"production") AND (evidence AND delivery AND failed AND alshned)',
          select: ["projectId", "environment", "message", "truncated"],
          order: "desc",
          limit: 1,
        });
        return Response.json({ ...one, events });
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      JSON.stringify({
        result: "read-authorized",
        verifiedPages: 1,
        matchedRows: events.length,
      }),
    );
  }
});

test("rejects a denied scope, unverified workload and partial or contaminated responses without leaking log text", async () => {
  for (const read of [
    () => new Response("private fixture", { status: 401 }),
    () => new Response("private fixture", { status: 403 }),
    () =>
      Response.json({
        ...one,
        pagination: { hasMore: true, nextCursor: "private fixture" },
      }),
    () =>
      Response.json({
        ...one,
        meta: { excludedIntervals: [{ start: "a", end: "b" }] },
      }),
    () =>
      Response.json({ ...one, events: [{ ...row, projectId: "prj_other" }] }),
    () => Response.json({ ...one, events: [{ ...row, truncated: true }] }),
    () =>
      Response.json({
        ...one,
        events: [{ ...row, timestamp: "2026-11-30T09:00:01.000Z" }],
      }),
    () => new Response("private fixture".repeat(6000)),
  ]) {
    const response = await probeBristolLogs(request(), {
      ...probe,
      send: async () => read(),
    });
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private fixture");
  }
  const res = await probeBristolLogs(request(), {
    ...probe,
    token: async () => {
      throw new Error("private fixture");
    },
    send: async () => {
      throw new Error("unexpected");
    },
  });
  expect(res.status).toBe(503);
  expect(await res.text()).toBe('{"result":"unverified-workload"}');
});

test("distinguishes denied project permissions from upstream unavailability", async () => {
  for (const [code, result] of [
    [401, "upstream-denied"],
    [403, "upstream-denied"],
    [429, "upstream-error"],
    [503, "upstream-error"],
  ] as const) {
    const response = await probeBristolLogs(request(), {
      ...probe,
      send: async () => new Response(null, { status: code }),
    });
    expect(await response.json()).toEqual({ result, upstreamStatus: code });
  }
});

test("rejects a probe that crosses expiry while authorizing or reading upstream", async () => {
  const deadline = Date.parse("2026-12-02T01:20:00Z");
  for (const stage of ["identity", "response"]) {
    let time = deadline - 1,
      calls = 0;
    const response = await probeBristolLogs(request(), {
      ...probe,
      now: () => time,
      token: async () => {
        if (stage === "identity") time = deadline;
        return "fixture";
      },
      send: async () => {
        calls++;
        time = deadline;
        return Response.json(one);
      },
    });
    expect(response.status).toBe(410);
    expect(calls).toBe(stage === "identity" ? 0 : 1);
  }
});

test("accepts an empty POST represented as a Node request stream", async () => {
  const res = await probeBristolLogs(
    request(bristolLogPath, "POST", token, ""),
    { ...probe, send: async () => Response.json(one) },
  );
  expect(res.status).toBe(200);
});
