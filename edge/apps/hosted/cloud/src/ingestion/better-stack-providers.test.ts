import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  parseBetterStackProviders,
  reportBetterStackProvider,
  type BetterStackFetch,
  type BetterStackProvidersMap,
} from "./better-stack-providers.ts";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

function fakeFetch(handler: (req: RecordedRequest) => Response | Promise<Response>) {
  const requests: RecordedRequest[] = [];

  const fetchImpl: BetterStackFetch = async (url, init) => {
    const headers = new Headers(init?.headers);

    const req: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      authorization: headers.get("Authorization"),
      body:
        init?.body !== undefined && init.body !== null ? JSON.parse(String(init.body)) : undefined,
    };

    requests.push(req);

    return handler(req);
  };

  return { fetchImpl, requests };
}

test("parseBetterStackProviders parses valid configs and rejects invalid JSON or unknown sources", async () => {
  expect(await Effect.runPromise(parseBetterStackProviders(undefined))).toEqual({});
  expect(await Effect.runPromise(parseBetterStackProviders("   "))).toEqual({});

  const valid = await Effect.runPromise(
    parseBetterStackProviders(
      JSON.stringify({
        row52: {
          resourceId: 9042660,
          heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/abc",
        },
        weberbrothers: { resourceId: 9058050 },
      }),
    ),
  );

  expect(valid).toEqual({
    row52: {
      resourceId: 9042660,
      heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/abc",
    },
    weberbrothers: { resourceId: 9058050 },
  });

  await expect(Effect.runPromise(parseBetterStackProviders("{bad json"))).rejects.toThrow(
    "BETTERSTACK_PROVIDERS is not valid JSON",
  );

  await expect(
    Effect.runPromise(parseBetterStackProviders(JSON.stringify({ bogus: { resourceId: 1 } }))),
  ).rejects.toThrow("BETTERSTACK_PROVIDERS must map ingestion sources");
});

test("reportBetterStackProvider pings heartbeat and resolves open degraded report on publish", async () => {
  const providers: BetterStackProvidersMap = {
    row52: {
      resourceId: 9042660,
      heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/row52-token",
    },
  };

  const { fetchImpl, requests } = fakeFetch((req) => {
    if (req.method === "HEAD") return new Response(null, { status: 200 });

    if (req.method === "GET") {
      return Response.json({
        data: [
          {
            id: "777",
            attributes: {
              affected_resources: [{ status_page_resource_id: "9042660", status: "degraded" }],
            },
          },
        ],
      });
    }

    return Response.json({ data: { id: "888" } }, { status: 201 });
  });

  await Effect.runPromise(
    reportBetterStackProvider({
      providers,
      apiToken: "bs-secret-token",
      statusPageId: 239393,
      source: "row52",
      state: "published",
      fetchImpl,
    }),
  );

  expect(requests).toHaveLength(3);
  expect(requests[0]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v1/heartbeat/row52-token",
    method: "HEAD",
  });
  expect(requests[1]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports?per_page=50",
    method: "GET",
    authorization: "Bearer bs-secret-token",
  });
  expect(requests[2]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports/777/status-updates",
    method: "POST",
    body: {
      message: "Row52 inventory updated successfully.",
      notify_subscribers: false,
      affected_resources: [{ status_page_resource_id: "9042660", status: "resolved" }],
    },
  });
});

test("reportBetterStackProvider still pings heartbeat when apiToken is omitted", async () => {
  const providers: BetterStackProvidersMap = {
    pyp: {
      resourceId: 9042661,
      heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/pyp-token",
    },
  };

  const { fetchImpl, requests } = fakeFetch(() => new Response(null, { status: 200 }));

  await Effect.runPromise(
    reportBetterStackProvider({
      providers,
      source: "pyp",
      state: "published",
      fetchImpl,
    }),
  );

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v1/heartbeat/pyp-token",
    method: "HEAD",
  });
});

test("reportBetterStackProvider opens a degraded report once on retrying without pinging heartbeat", async () => {
  const providers: BetterStackProvidersMap = {
    pullapart: {
      resourceId: 9042663,
      heartbeatUrl: "https://uptime.betterstack.com/api/v1/heartbeat/pap-token",
    },
  };

  const { fetchImpl, requests } = fakeFetch((req) => {
    if (req.method === "GET") return Response.json({ data: [] });

    return Response.json({ data: { id: "999" } }, { status: 201 });
  });

  await Effect.runPromise(
    reportBetterStackProvider({
      providers,
      apiToken: "bs-secret-token",
      statusPageId: 239393,
      source: "pullapart",
      state: "retrying",
      fetchImpl,
    }),
  );

  expect(requests).toHaveLength(2);
  expect(requests[0]?.method).toBe("GET");
  expect(requests[1]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports",
    method: "POST",
    body: {
      title: "Pull-A-Part / U-Pull-&-Pay update delayed",
      report_type: "manual",
      notify_subscribers: false,
      affected_resources: [{ status_page_resource_id: "9042663", status: "degraded" }],
    },
  });
});

test("reportBetterStackProvider skips sources not configured in BETTERSTACK_PROVIDERS", async () => {
  const { fetchImpl, requests } = fakeFetch(() => new Response(null, { status: 200 }));

  await Effect.runPromise(
    reportBetterStackProvider({
      providers: {},
      apiToken: "bs-secret-token",
      source: "aero",
      state: "published",
      fetchImpl,
    }),
  );

  expect(requests).toHaveLength(0);
});

test("reportBetterStackProvider paginates status reports so retrying does not duplicate and published resolves all open reports", async () => {
  const providers: BetterStackProvidersMap = {
    northwest: { resourceId: 9058048 },
  };

  const makePaginatedFetch = () =>
    fakeFetch((req) => {
      if (req.method === "GET" && req.url.endsWith("/status-reports?per_page=50")) {
        return Response.json({
          data: [
            {
              id: "1001",
              attributes: {
                affected_resources: [{ status_page_resource_id: "9058048", status: "resolved" }],
              },
            },
          ],
          pagination: {
            next: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports?page=2&per_page=50",
          },
        });
      }

      if (req.method === "GET" && req.url.endsWith("/status-reports?page=2&per_page=50")) {
        return Response.json({
          data: [
            {
              id: "2001",
              attributes: {
                affected_resources: [{ status_page_resource_id: "9058048", status: "degraded" }],
              },
            },
            {
              id: "2002",
              attributes: {
                affected_resources: [{ status_page_resource_id: "9058048", status: "degraded" }],
              },
            },
          ],
          pagination: { next: null },
        });
      }

      return Response.json({ data: { id: "3000" } }, { status: 201 });
    });

  const retryRun = makePaginatedFetch();

  await Effect.runPromise(
    reportBetterStackProvider({
      providers,
      apiToken: "bs-secret-token",
      statusPageId: 239393,
      source: "northwest",
      state: "retrying",
      fetchImpl: retryRun.fetchImpl,
    }),
  );

  expect(retryRun.requests).toHaveLength(2);
  expect(retryRun.requests.every((req) => req.method === "GET")).toBe(true);

  const publishRun = makePaginatedFetch();

  await Effect.runPromise(
    reportBetterStackProvider({
      providers,
      apiToken: "bs-secret-token",
      statusPageId: 239393,
      source: "northwest",
      state: "published",
      fetchImpl: publishRun.fetchImpl,
    }),
  );

  expect(publishRun.requests).toHaveLength(4);
  expect(publishRun.requests[2]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports/2001/status-updates",
    method: "POST",
  });
  expect(publishRun.requests[3]).toMatchObject({
    url: "https://uptime.betterstack.com/api/v2/status-pages/239393/status-reports/2002/status-updates",
    method: "POST",
  });
});
