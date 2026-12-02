import { observePypStep, type PypCurlCall } from "./pyp-field-step";
import { expect, spyOn, test } from "bun:test";
import * as Sentry from "@sentry/nextjs";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";
import {
  acquireDirectPypSession,
  parsePypDirectoryHtml,
} from "./pyp-direct-session";
import {
  observePypNativeChunk,
  type PypNativeResponse,
} from "./pyp-native-observer";

const location = {
  LocationCode: "1265",
  LocationPageURL: "/inventory/test-1265/",
  Name: "PYP Test",
  DisplayName: "Test",
  Address: "1 Main St",
  City: "Test",
  State: "California",
  StateAbbr: "CA",
  Zip: "90000",
  Phone: "555-0100",
  Lat: 34,
  Lng: -118,
  Distance: 0,
  LegacyCode: "265",
  Primo: "",
  Urls: {
    Store: "",
    Interchange: "",
    Inventory: "",
    Prices: "",
    Directions: "",
    SellACar: "",
    Contact: "",
    CustomerServiceChat: null,
    CarbuyChat: null,
    Deals: "",
    Parts: "",
  },
};

test("reads the CSRF token and complete location array from PYP HTML", () => {
  const locations = Array.from({ length: 20 }, (_, index) => ({
    ...location,
    LocationCode: String(1265 + index),
    Name: index === 0 ? "Test ] yard" : location.Name,
  }));
  const html = `
    <script>var _locationList=${JSON.stringify(locations)};</script>
    <input name="__RequestVerificationToken" type="hidden" value="test-token" />
  `;
  const result = parsePypDirectoryHtml(html);
  expect(result.csrfToken).toBe("test-token");
  expect(result.locations).toHaveLength(20);
  expect(result.locations[0]?.locationCode).toBe("1265");
  expect(result.locations[0]?.name).toBe("Test ] yard");
});

test("rejects a Cloudflare challenge instead of treating it as inventory", () => {
  expect(() =>
    parsePypDirectoryHtml("<title>Just a moment...</title>"),
  ).toThrow("omitted CSRF token");
});

test("observes only the native directory array and successful page bytes without sending another request on archive failure", async () => {
  const directory = JSON.stringify(
    Array.from({ length: 20 }, (_, index) => ({
      ...location,
      Name: "Café ]",
      LocationCode: String(1265 + index),
    })),
    null,
    1,
  );
  // A replacement-decoded message still passes the legacy schema. Archiving
  // the parsed JSON or a UTF-8 re-encoding would change the source bytes.
  const page = Buffer.concat([
    Buffer.from('{"Success":true,"Errors":[],"Messages":["'),
    Buffer.from([0xff]),
    Buffer.from(
      '"],"ResponseData":{"Request":{"YardCode":["1265"],"Filter":"","PageSize":500,"PageNumber":1,"FilterDeals":false},"Vehicles":[]}}\n',
    ),
  ]);
  let sends = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      sends++;
      if (new URL(request.url).pathname === "/inventory/")
        return new Response(
          `<script>/* 雪 */ var _locationList = ${directory};</script><input name="__RequestVerificationToken" value="sensitive-bootstrap-token">`,
          { headers: { "Set-Cookie": "sensitive-cookie=123" } },
        );
      return new Response(page);
    },
  });
  const fetchPage = () =>
    acquireDirectPypSession({ baseUrl: server.url.origin }).pipe(
      Effect.flatMap((session) => session.fetchFilterPage("1265", 0, 500)),
      Effect.scoped,
      Effect.runPromise,
    );
  try {
    const bodies: PypNativeResponse[] = [];
    const start = Date.now();
    const calls: PypCurlCall[] = [];
    const observed = await observePypStep(
      () =>
        observePypNativeChunk(async (response) => {
          bodies.push(response);
        }, fetchPage),
      async (census) => {
        expect(census.overflow).toBe(0);
        calls.push(...census.calls);
      },
    );
    expect(calls.map((call) => [call.attemptId, call.finishedAt])).toEqual(
      bodies.map((body) => [body.attemptId, body.receivedAt]),
    );
    expect(
      calls.map((call) => [call.physical, call.status, call.yard, call.page]),
    ).toEqual([
      ["sent", 200, null, null],
      ["sent", 200, "1265", 0],
    ]);
    expect(observed.complete).toBe(true);
    expect(observed.value.Messages).toEqual(["�"]);
    expect(bodies.map((response) => response.kind)).toEqual([
      "directory",
      "page",
    ]);
    const [bootstrap, result] = bodies;
    if (!bootstrap || result?.kind !== "page")
      throw new Error("Expected both native responses");
    expect(new TextDecoder().decode(bootstrap.body.buffer)).toBe(directory);
    expect(Buffer.from(result.body)).toEqual(page);
    expect([result.yard, result.page]).toEqual(["1265", 0]);
    expect(result.attemptId).not.toBe(bootstrap.attemptId);
    for (const response of bodies) {
      expect(response.attemptId).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
      );
      expect(response.receivedAt).toBeGreaterThanOrEqual(start);
      expect(response.receivedAt).toBeLessThanOrEqual(Date.now());
    }
    expect(sends).toBe(2);
    const failed = await observePypNativeChunk(async (response) => {
      if (response.kind === "page") throw new Error("Archive delivery failed");
    }, fetchPage);
    expect(failed.complete).toBe(false);
    expect(failed.value).toEqual(observed.value);
    expect(sends).toBe(4);
  } finally {
    server.stop(true);
  }
});

test("curl carries session headers, retries transient failures, and rejects permanent errors", async () => {
  const locations = Array.from({ length: 20 }, (_, index) => ({
    ...location,
    LocationCode: String(1265 + index),
  }));
  const requests: Array<{
    page: string | null;
    cookie: string | null;
    token: string | null;
    referer: string | null;
  }> = [];
  let transientAttempts = 0;
  let disconnectAttempts = 0;
  let exhaustedAttempts = 0;
  let nonstandardServerErrorAttempts = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/inventory/") {
        return new Response(
          `<script>var _locationList=${JSON.stringify(locations)};</script><input name="__RequestVerificationToken" value="test-csrf" />`,
          { headers: { "Set-Cookie": "test-session=ready; Path=/" } },
        );
      }
      if (url.pathname !== "/DesktopModules/pyp_api/api/Inventory/Filter") {
        return new Response("unexpected path", { status: 404 });
      }
      requests.push({
        page: url.searchParams.get("page"),
        cookie: request.headers.get("cookie"),
        token: request.headers.get("requestverificationtoken"),
        referer: request.headers.get("referer"),
      });
      if (url.searchParams.get("page") === "1") {
        return new Response("blocked", {
          status: 403,
          headers: { "CF-Mitigated": "Challenge" },
        });
      }
      if (url.searchParams.get("page") === "2" && transientAttempts++ === 0) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      if (url.searchParams.get("page") === "3" && disconnectAttempts++ === 0) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial"));
              setTimeout(() => controller.error(), 10);
            },
          }),
          { headers: { "Content-Length": "1000" } },
        );
      }
      if (url.searchParams.get("page") === "4") {
        exhaustedAttempts++;
        return new Response("temporarily unavailable", { status: 503 });
      }
      if (
        url.searchParams.get("page") === "5" &&
        nonstandardServerErrorAttempts++ === 0
      ) {
        return new Response("temporarily unavailable", { status: 529 });
      }
      return Response.json({
        Success: true,
        Errors: [],
        ResponseData: {
          Request: {
            YardCode: ["1265"],
            Filter: "",
            PageSize: 500,
            PageNumber: 1,
            FilterDeals: false,
          },
          Vehicles: [
            {
              YardCode: "1265",
              Section: "Yard",
              Row: "1",
              SpaceNumber: "2",
              Color: "Blue",
              Year: "2020",
              Make: "HONDA",
              Model: "CIVIC",
              InYardDate: "2026-02-05T14:07:19Z",
              StockNumber: "1265-1",
              Vin: "2HGFC2F84LH554430",
              Photos: [],
            },
          ],
        },
        Messages: [],
      });
    },
  });
  const temporaryRoot = await mkdtemp(join(tmpdir(), "pyp-session-test-"));
  const retryLogs = spyOn(Sentry.logger, "warn").mockImplementation(() => {});
  try {
    const traffic = new CrawlTraffic();
    const result = await crawlTraffic.run(traffic, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* acquireDirectPypSession({
            baseUrl: server.url.origin,
            temporaryRoot,
          });
          const page = yield* session.fetchFilterPage("1265", 0, 500);
          const blocked = yield* session
            .fetchFilterPage("1265", 1, 500)
            .pipe(Effect.either);
          const recovered = yield* session.fetchFilterPage("1265", 2, 500);
          const recoveredDisconnect = yield* session.fetchFilterPage(
            "1265",
            3,
            500,
          );
          const exhausted = yield* session
            .fetchFilterPage("1265", 4, 500)
            .pipe(Effect.either);
          const recoveredServerError = yield* session.fetchFilterPage(
            "1265",
            5,
            500,
          );
          return {
            locations: session.locations,
            page,
            blocked,
            recovered,
            recoveredDisconnect,
            exhausted,
            recoveredServerError,
          };
        }),
      ).pipe(Effect.runPromise),
    );
    expect(traffic.rows()).toEqual(
      [
        { yard: undefined, status: 200, challenge: false, count: 1 },
        { yard: "1265", status: 200, challenge: false, count: 5 },
        { yard: "1265", status: 403, challenge: true, count: 1 },
        { yard: "1265", status: 503, challenge: false, count: 4 },
        { yard: "1265", status: 529, challenge: false, count: 1 },
      ].map(({ yard, status, challenge, count }) => ({
        utcDay: expect.any(Number),
        host: "127.0.0.1",
        transport: "http",
        ...(yard && { yard }),
        outcome: { kind: "response", status, challenge },
        count,
      })),
    );

    expect(result.locations).toHaveLength(20);
    expect(result.page.ResponseData.Vehicles[0]?.Vin).toBe("2HGFC2F84LH554430");
    expect(result.blocked._tag).toBe("Left");
    if (result.blocked._tag !== "Left") {
      throw new Error("Expected HTTP 403 failure");
    }
    expect(result.blocked.left.message).toContain("status 403");
    expect(result.recovered.ResponseData.Vehicles[0]?.Vin).toBe(
      "2HGFC2F84LH554430",
    );
    expect(transientAttempts).toBe(2);
    expect(result.recoveredDisconnect.ResponseData.Vehicles[0]?.Vin).toBe(
      "2HGFC2F84LH554430",
    );
    expect(disconnectAttempts).toBe(2);
    expect(result.exhausted._tag).toBe("Left");
    if (result.exhausted._tag !== "Left") {
      throw new Error("Expected exhausted HTTP 503 failure");
    }
    expect(result.exhausted.left.message).toContain("status 503");
    expect(exhaustedAttempts).toBe(3);
    expect(result.recoveredServerError.ResponseData.Vehicles).toHaveLength(1);
    expect(nonstandardServerErrorAttempts).toBe(2);
    expect(
      retryLogs.mock.calls.filter(
        ([message]) => message === "PYP direct HTTP request retry",
      ),
    ).toHaveLength(5);
    expect(requests).toEqual(
      ["0", "1", "2", "2", "3", "3", "4", "4", "4", "5", "5"].map((page) => ({
        page,
        cookie: "test-session=ready",
        token: "test-csrf",
        referer: `${server.url.origin}/inventory/`,
      })),
    );
    expect(await readdir(temporaryRoot)).toEqual([]);
  } finally {
    retryLogs.mockRestore();
    server.stop(true);
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}, 10000);

test("counts a sent curl request with no response and excludes connection refusals on retry", async () => {
  const server = createServer((request) => {
    server.close();
    request.socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected loopback port");
    const traffic = new CrawlTraffic();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await crawlTraffic.run(traffic, () =>
      acquireDirectPypSession({ baseUrl }).pipe(
        Effect.scoped,
        Effect.either,
        Effect.runPromise,
      ),
    );
    if (result._tag !== "Left")
      throw new Error("Expected curl connection refusal on retry");
    expect(result.left.message).toContain("curl exit 7");
    expect(traffic.rows()).toEqual([
      {
        utcDay: expect.any(Number),
        host: "127.0.0.1",
        transport: "http",
        outcome: { kind: "unanswered" },
        count: 1,
      },
    ]);
  } finally {
    server.close();
  }
}, 10000);

test("a budgeted curl settles Retry-After under the same ID before any retry", async () => {
  const { withPypPermit } = await import("./pyp-permit");
  const { ProviderCapacityDeferred } = await import("./provider-chunk-clock");
  const permits: { id: string; yard: string | null }[] = [];
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("", {
        status: 429,
        headers: { "Retry-After": "90" },
      });
    },
  });
  const settled: { id: string; outcome: unknown }[] = [];
  const receipts: PypCurlCall[] = [];
  try {
    const work = () =>
      acquireDirectPypSession({ baseUrl: server.url.origin }).pipe(
        Effect.scoped,
        Effect.runPromise,
      );
    await expect(
      observePypStep(
        () =>
          withPypPermit(
            {
              async admit({ id, yard }) {
                permits.push({ id, yard });
                if (settled.length) {
                  throw new ProviderCapacityDeferred({
                    provider: "PYP",
                    detail: "test blocks retry",
                  });
                }
                return performance.now() + 1000;
              },
              async finish(id, outcome) {
                settled.push({ id, outcome });
              },
            },
            work,
          ),
        async ({ calls }) => {
          receipts.push(...calls);
        },
      ),
    ).rejects.toThrow("test blocks retry");
    expect(calls).toBe(1);
    expect(permits).toHaveLength(2);
    const [first, retry] = permits;
    if (!first || !retry)
      throw new Error("Expected distinct first and retry grants.");
    expect(settled).toEqual([
      {
        id: first.id,
        outcome: {
          kind: "response",
          status: 429,
          challenge: false,
          retryAfter: "90",
        },
      },
    ]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      attemptId: settled[0]?.id,
      retryAfter: "90",
      physical: "sent",
    });
    expect(retry.id).not.toBe(first.id);
  } finally {
    server.stop(true);
  }
});
