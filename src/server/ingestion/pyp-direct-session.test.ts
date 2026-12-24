import { expect, spyOn, test } from "bun:test";
import * as Sentry from "@sentry/nextjs";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";
import { parsePypInventoryPageHtml } from "./pyp-api";
import {
  acquireDirectPypSession,
  parsePypLocationsJson,
  PypHttpStatusError,
} from "./pyp-direct-session";
import { observePypStep, type PypCurlCall } from "./pyp-field-step";
import {
  observePypNativeChunk,
  type PypNativeResponse,
} from "./pyp-native-observer";

const apiLocation = {
  gyant_iid: "1265",
  gyant_id: 519,
  public_name: "Anaheim",
  slug: "1235-s-beach-boulevard",
  address: "1235 S Beach Boulevard",
  city: "Anaheim",
  state: "CA",
  postal_code: "92804-4804",
  latitude: 33.816039,
  longitude: -117.994843,
  phone: "(800) 962-2277",
  dba: "1265 PICK YOUR PART - ANAHEIM",
};

function renderPageHtml(
  slug: string,
  pageNumber: number,
  options: { readonly hasNextPage?: boolean; readonly vin?: string } = {},
) {
  const encodedSlug = encodeURIComponent(slug);
  const vin = options.vin ?? "2HGFC2F84LH554430";
  const card = JSON.stringify({
    title: "2020 HONDA CIVIC",
    images: [
      "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_1_front_left_corner.jpg?w=500&h=500",
    ],
    color: "Blue",
    stockNumber: "1265-1",
    section: "Yard",
    row: "1",
    space: "2",
    vin,
    availableDate: "12/21/2026",
    url: `https://www.pyp.com/yard-inventory/${encodedSlug}/2020-honda-civic/${vin}`,
  })
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;");
  const nextLink = options.hasNextPage
    ? `<a href="/yard-inventory/${encodedSlug}?page=${pageNumber + 1}" rel="next" data-next-page>More vehicles</a>`
    : "";
  return `<!DOCTYPE html><html><body><div id="yard-vehicle-results"><div data-vehicle-grid><article class="vehicle-card" data-vehicle="${card}"><a href="/yard-inventory/find-parts/${encodedSlug}?year=2020&amp;make=HONDA&amp;model=CIVIC">Find Parts</a></article></div>${nextLink}</div></body></html>`;
}

test("decodes the /api/locations JSON array and rejects too-small directories", () => {
  const locations = Array.from({ length: 20 }, (_, index) => ({
    ...apiLocation,
    gyant_iid: String(1265 + index),
    public_name: index === 0 ? "Anaheim" : `Yard ${index}`,
    slug: index === 0 ? "400 Workman Road" : `yard-${index}`,
  }));
  const result = parsePypLocationsJson(JSON.stringify(locations));
  expect(result).toHaveLength(20);
  expect(result[0]?.locationCode).toBe("1265");
  expect(result[0]?.encodedSlug).toBe("400%20Workman%20Road");
  expect(result[0]?.name).toBe("Pick Your Part - Anaheim");

  expect(() => parsePypLocationsJson("[]")).toThrow("expected at least 20");
});

test("rejects a Cloudflare challenge instead of treating it as inventory", () => {
  expect(() =>
    parsePypInventoryPageHtml("<title>Just a moment...</title>", {
      storeCode: "1265",
      slug: "1235-s-beach-boulevard",
      pageNumber: 1,
    }),
  ).toThrow("omitted #yard-vehicle-results");
});

test("observes only the native directory JSON and successful page bytes without sending another request on archive failure", async () => {
  const directory = JSON.stringify(
    Array.from({ length: 20 }, (_, index) => ({
      ...apiLocation,
      public_name: "Café",
      gyant_iid: String(1265 + index),
      slug: `yard-${index}`,
    })),
    null,
    1,
  );
  const pageBytes = Buffer.from(renderPageHtml("yard-0", 1), "utf8");
  let sends = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      sends++;
      if (new URL(request.url).pathname === "/api/locations")
        return new Response(directory, {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "sensitive-cookie=123",
            "Retry-After": "9".repeat(97),
          },
        });
      return new Response(pageBytes, {
        headers: {
          "Content-Type": "text/html; charset=UTF-8",
          "Retry-After": "7",
        },
      });
    },
  });
  const fetchPage = () =>
    acquireDirectPypSession({ baseUrl: server.url.origin }).pipe(
      Effect.flatMap((session) => session.fetchInventoryPage("1265", 0)),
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
      ["sent", 200, "1265", 1],
    ]);
    expect(observed.complete).toBe(true);
    expect(observed.value.kind).toBe("page");
    expect(bodies.map((response) => response.kind)).toEqual([
      "directory",
      "page",
    ]);
    const [bootstrap, result] = bodies;
    if (!bootstrap || result?.kind !== "page")
      throw new Error("Expected both native responses");
    expect(new TextDecoder().decode(bootstrap.body.buffer)).toBe(directory);
    expect(Buffer.from(result.body)).toEqual(pageBytes);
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

    const passiveCalls: PypCurlCall[] = [];
    const passive = await observePypStep(
      fetchPage,
      async ({ calls }) => {
        passiveCalls.push(...calls);
      },
      true,
    );
    expect(passiveCalls.map(({ retryAfter }) => retryAfter)).toEqual([
      null,
      "7",
    ]);
    expect(passive).toEqual(observed.value);
    expect(sends).toBe(6);
  } finally {
    server.stop(true);
  }
});

test("curl carries session cookies, handles 404 lookahead, retries transient failures, and rejects permanent errors", async () => {
  const locations = Array.from({ length: 20 }, (_, index) => ({
    ...apiLocation,
    gyant_iid: String(1265 + index),
    slug: index === 0 ? "1235-s-beach-boulevard" : `yard-${index}`,
  }));
  const requests: Array<{
    page: string | null;
    cookie: string | null;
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
      if (url.pathname === "/api/locations") {
        return new Response(JSON.stringify(locations), {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "test-session=ready; Path=/",
          },
        });
      }
      if (url.pathname !== "/yard-inventory/1235-s-beach-boulevard") {
        return new Response("unexpected path", { status: 404 });
      }
      const pageParam = url.searchParams.get("page");
      requests.push({
        page: pageParam,
        cookie: request.headers.get("cookie"),
        referer: request.headers.get("referer"),
      });
      if (pageParam === "2") {
        return new Response("blocked", {
          status: 403,
          headers: { "CF-Mitigated": "Challenge" },
        });
      }
      if (pageParam === "3" && transientAttempts++ === 0) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      if (pageParam === "4" && disconnectAttempts++ === 0) {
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
      if (pageParam === "5") {
        exhaustedAttempts++;
        return new Response("temporarily unavailable", { status: 503 });
      }
      if (pageParam === "6" && nonstandardServerErrorAttempts++ === 0) {
        return new Response("temporarily unavailable", { status: 529 });
      }
      if (pageParam === "7") {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        renderPageHtml("1235-s-beach-boulevard", Number(pageParam ?? "1")),
        { headers: { "Content-Type": "text/html; charset=UTF-8" } },
      );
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
          const page = yield* session.fetchInventoryPage("1265", 0);
          const blocked = yield* session
            .fetchInventoryPage("1265", 1)
            .pipe(Effect.either);
          const recovered = yield* session.fetchInventoryPage("1265", 2);
          const recoveredDisconnect = yield* session.fetchInventoryPage(
            "1265",
            3,
          );
          const exhausted = yield* session
            .fetchInventoryPage("1265", 4)
            .pipe(Effect.either);
          const recoveredServerError = yield* session.fetchInventoryPage(
            "1265",
            5,
          );
          const lookaheadMissing = yield* session.fetchInventoryPage("1265", 6);
          return {
            locations: session.locations,
            page,
            blocked,
            recovered,
            recoveredDisconnect,
            exhausted,
            recoveredServerError,
            lookaheadMissing,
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
        { yard: "1265", status: 404, challenge: false, count: 1 },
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
    expect(result.page.kind).toBe("page");
    if (result.page.kind !== "page") throw new Error("Expected page 1");
    expect(result.page.page.vehicles[0]?.vin).toBe("2HGFC2F84LH554430");
    expect(result.blocked._tag).toBe("Left");
    if (result.blocked._tag !== "Left") {
      throw new Error("Expected HTTP 403 failure");
    }
    expect(result.blocked.left.message).toContain("status 403");
    expect(result.blocked.left.cause).toBeInstanceOf(PypHttpStatusError);
    if (result.blocked.left.cause instanceof PypHttpStatusError) {
      expect(result.blocked.left.cause.challenge).toBe(true);
    }
    expect(result.recovered.kind).toBe("page");
    expect(transientAttempts).toBe(2);
    expect(result.recoveredDisconnect.kind).toBe("page");
    expect(disconnectAttempts).toBe(2);
    expect(result.exhausted._tag).toBe("Left");
    if (result.exhausted._tag !== "Left") {
      throw new Error("Expected exhausted HTTP 503 failure");
    }
    expect(result.exhausted.left.message).toContain("status 503");
    expect(exhaustedAttempts).toBe(3);
    expect(result.recoveredServerError.kind).toBe("page");
    expect(nonstandardServerErrorAttempts).toBe(2);
    expect(result.lookaheadMissing).toEqual({
      kind: "not_found",
      storeCode: "1265",
      pageNumber: 6,
    });
    expect(
      retryLogs.mock.calls.filter(
        ([message]) => message === "PYP direct HTTP request retry",
      ),
    ).toHaveLength(5);
    expect(requests).toEqual(
      ["1", "2", "3", "3", "4", "4", "5", "5", "5", "6", "6", "7"].map(
        (page) => ({
          page,
          cookie: "test-session=ready",
          referer: `${server.url.origin}/yard-inventory/1235-s-beach-boulevard`,
        }),
      ),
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

test("fetchInventoryPages batches pages via curl --parallel, retries transient 503, handles 404 lookahead, and cleans temp files", async () => {
  const locations = Array.from({ length: 20 }, (_, index) => ({
    ...apiLocation,
    gyant_iid: String(1265 + index),
    slug: index === 0 ? "1235-s-beach-boulevard" : `yard-${index}`,
  }));
  let transientPage3Attempts = 0;
  const cookiesSeen: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/locations") {
        return new Response(JSON.stringify(locations), {
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "batch-session=ready; Path=/",
          },
        });
      }
      if (url.pathname !== "/yard-inventory/1235-s-beach-boulevard") {
        return new Response("unexpected path", { status: 404 });
      }
      cookiesSeen.push(request.headers.get("cookie"));
      const pageParam = url.searchParams.get("page");
      if (pageParam === "3" && transientPage3Attempts++ === 0) {
        return new Response("temporary outage", { status: 503 });
      }
      if (pageParam === "5") {
        return new Response("not found", { status: 404 });
      }
      if (pageParam === "6") {
        return new Response("challenge", {
          status: 403,
          headers: { "CF-Mitigated": "Challenge", "Retry-After": "90" },
        });
      }
      return new Response(
        renderPageHtml("1235-s-beach-boulevard", Number(pageParam ?? "1")),
        { headers: { "Content-Type": "text/html; charset=UTF-8" } },
      );
    },
  });
  const temporaryRoot = await mkdtemp(join(tmpdir(), "pyp-batch-test-"));
  const retryLogs = spyOn(Sentry.logger, "warn").mockImplementation(() => {});
  try {
    const outcomes = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* acquireDirectPypSession({
            baseUrl: server.url.origin,
            temporaryRoot,
          });
          if (!session.fetchInventoryPages) {
            throw new Error("Expected fetchInventoryPages");
          }
          return yield* session.fetchInventoryPages("1265", [1, 2, 3, 4, 5]);
        }),
      ),
    );
    expect(outcomes).toHaveLength(5);
    expect(outcomes[0]?._tag).toBe("Right");
    expect(outcomes[1]?._tag).toBe("Right");
    expect(outcomes[2]?._tag).toBe("Right");
    expect(outcomes[3]?._tag).toBe("Right");
    if (outcomes[3]?._tag === "Right") {
      expect(outcomes[3].right).toEqual({
        kind: "not_found",
        storeCode: "1265",
        pageNumber: 4,
      });
    }
    expect(outcomes[4]?._tag).toBe("Left");
    if (outcomes[4]?._tag === "Left") {
      expect(outcomes[4].left.cause).toBeInstanceOf(PypHttpStatusError);
      if (outcomes[4].left.cause instanceof PypHttpStatusError) {
        expect(outcomes[4].left.cause.status).toBe(403);
        expect(outcomes[4].left.cause.challenge).toBe(true);
        expect(outcomes[4].left.cause.retryAfterMs).toBe(90_000);
      }
    }
    expect(transientPage3Attempts).toBe(2);
    expect(
      cookiesSeen.every((cookie) => cookie === "batch-session=ready"),
    ).toBe(true);
    expect(await readdir(temporaryRoot)).toEqual([]);
  } finally {
    retryLogs.mockRestore();
    server.stop(true);
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}, 10000);
