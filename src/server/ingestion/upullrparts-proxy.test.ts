import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Layer } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { Config, Database } from "./context";
import images from "./fixtures/upullrparts-images.json";
import fixture from "./fixtures/upullrparts-vehicle.json";
import { IngestionProxy } from "./ingestion-proxy";
import { ProviderRefusedDeferred } from "./provider-chunk-clock";
import {
  fetchUpullRPartsMakes,
  fetchUpullRPartsVehicles,
  UpullRPartsProviderError,
} from "./upullrparts-client";
import {
  makeUpullRPartsTokenSearch,
  streamUpullRPartsInventory,
  streamUpullRPartsInventoryWithSearch,
  UpullRPartsStreamError,
} from "./upullrparts-connector";
import { UpullRPartsHistory } from "./upullrparts-history";
import type { UpullRPartsTokens } from "./upullrparts-turnstile";

const PROXY = "http://user_proxy:secretPass99@core-residential.evomi.com:1000";
const SEARCH = {
  site: "3",
  beginDate: "2026-12-30",
  endDate: "2027-01-01",
  makes: "",
} as const;

interface Sent {
  url: string;
  proxy: string | undefined;
  userAgent: string | null;
  params: Record<string, string>;
}

/** Records every request and answers the `n`th (from 1) with `answer`. */
function record(answer: (sent: Sent, n: number) => Response): Sent[] {
  const requests: Sent[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const sent: Sent = {
          url: String(input),
          proxy:
            init && "proxy" in init && typeof init.proxy === "string"
              ? init.proxy
              : undefined,
          userAgent: new Headers(init?.headers).get("user-agent"),
          params: Object.fromEntries(
            new URLSearchParams(
              typeof init?.body === "string" ? init.body : "",
            ),
          ),
        };
        requests.push(sent);
        return answer(sent, requests.length);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return requests;
}

function tunnelReset(): never {
  throw Object.assign(new Error(`ECONNRESET through ${PROXY}`), {
    code: "ECONNRESET",
  });
}

function numberedTokens(): UpullRPartsTokens {
  let minted = 0;
  return { take: Effect.sync(() => `token-${++minted}`) };
}

const configWithProxy = (ingestionProxyUrl: string | undefined) =>
  Layer.mergeAll(
    Layer.succeed(Config, {
      betterStackHeartbeatUrl: undefined,
      hyperbrowserApiKey: "",
      kernelApiKey: undefined,
      ingestionProxyUrl,
    }),
    Layer.succeed(Database, null),
  );

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

describe("U Pull R Parts through the ingestion proxy", () => {
  test("sends the V5.0 search through the proxy as JunkyardIndex/1.0", async () => {
    const requests = record(() => Response.json([fixture]));
    const rows = await Effect.runPromise(
      fetchUpullRPartsVehicles(SEARCH, "token-1", PROXY),
    );
    expect(rows).toEqual([fixture]);
    expect(requests).toEqual([
      {
        url: "https://upullrparts.com/wp-admin/admin-ajax.php",
        proxy: PROXY,
        userAgent: "JunkyardIndex/1.0",
        params: {
          action: "doAaaApiCall",
          apiAction: "getVehicles",
          site: "3",
          makes: "",
          models: "0",
          years: "0",
          beginDate: "2026-12-30",
          endDate: "2027-01-01",
          turnstileToken: "token-1",
        },
      },
    ]);
  });

  test("never resends a token when the proxy tunnel breaks: the search goes again with a new one", async () => {
    const requests = record((_sent, n) =>
      n === 1 ? tunnelReset() : Response.json([fixture]),
    );
    const search = makeUpullRPartsTokenSearch(
      numberedTokens(),
      (request) => request,
      PROXY,
    );
    expect(await Effect.runPromise(search(SEARCH))).toEqual([fixture]);
    expect(requests.map((sent) => sent.params.turnstileToken)).toEqual([
      "token-1",
      "token-2",
    ]);
  });

  test("a search that keeps failing names no proxy credentials", async () => {
    const requests = record(tunnelReset);
    const error = await Effect.runPromise(
      Effect.flip(
        makeUpullRPartsTokenSearch(
          numberedTokens(),
          (request) => request,
          PROXY,
        )(SEARCH),
      ),
    );
    expect(requests).toHaveLength(2);
    expect(error.message).toContain("ECONNRESET");
    expect(error.message).not.toContain("secretPass99");
    expect(error.message).not.toContain("token-");
  });

  test.each([307, 308])(
    "never follows an HTTP %i redirect, which would resend the token",
    async (status) => {
      const received: { path: string; token: string | null }[] = [];
      const server = Bun.serve({
        port: 0,
        fetch: async (request) => {
          const { pathname } = new URL(request.url);
          received.push({
            path: pathname,
            token: new URLSearchParams(await request.text()).get(
              "turnstileToken",
            ),
          });
          return pathname === "/moved"
            ? Response.json([fixture])
            : new Response(null, { status, headers: { Location: "/moved" } });
        },
      });
      const send = globalThis.fetch;
      spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          (_url: RequestInfo | URL, init?: RequestInit) =>
            send(`http://127.0.0.1:${server.port}/search`, init),
          { preconnect: send.preconnect },
        ),
      );
      try {
        const error = await Effect.runPromise(
          Effect.flip(
            makeUpullRPartsTokenSearch(
              numberedTokens(),
              (request) => request,
            )(SEARCH),
          ),
        );
        expect(error).toBeInstanceOf(UpullRPartsProviderError);
      } finally {
        await server.stop(true);
      }
      expect(received).toEqual([
        { path: "/search", token: "token-1" },
        { path: "/search", token: "token-2" },
      ]);
    },
  );

  const refused = (status: number) => () =>
    new Response("<html>refused</html>", { status });
  test.each([
    { name: "HTTP 403", answer: refused(403), deferred: false },
    { name: "HTTP 429", answer: refused(429), deferred: true },
    { name: "HTTP 500", answer: refused(500), deferred: false },
    { name: "HTTP 503", answer: refused(503), deferred: false },
    {
      name: "a timeout",
      answer: () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      deferred: true,
    },
    {
      name: "a body that is not JSON",
      answer: () => new Response("<html>robot check</html>"),
      deferred: false,
    },
  ])(
    "$name sends the search once more with a new token, then ends the chunk without reusing one",
    async ({ answer, deferred }) => {
      const requests = record(answer);
      const error = await Effect.runPromise(
        Effect.flip(
          makeUpullRPartsTokenSearch(
            numberedTokens(),
            (request) => request,
            PROXY,
          )(SEARCH),
        ),
      );
      expect(error).toBeInstanceOf(
        deferred ? ProviderRefusedDeferred : UpullRPartsProviderError,
      );
      expect(requests.map((sent) => sent.params.turnstileToken)).toEqual([
        "token-1",
        "token-2",
      ]);
      expect(error.message).not.toContain("token-");
      expect(error.message).not.toContain("secretPass99");
    },
  );

  test.each(["", "  \n"])(
    "a blank proxy URL (%j) fails the chunk and sends nothing",
    async (ingestionProxyUrl) => {
      const requests = record(() => Response.json(["FORD"]));
      const error = await Effect.runPromise(
        Effect.flip(
          streamUpullRPartsInventory({
            loadState: async () => undefined,
            onBatch: () => Effect.void,
          }).pipe(Effect.provide(configWithProxy(ingestionProxyUrl))),
        ),
      );
      expect(error).toBeInstanceOf(UpullRPartsStreamError);
      expect(error.message).toContain("INGESTION_PROXY_URL is set but blank");
      expect(requests).toEqual([]);
    },
  );

  test("a token-free request is resent once from another address when the tunnel breaks", async () => {
    const requests = record((_sent, n) =>
      n === 1 ? tunnelReset() : Response.json(["FORD"]),
    );
    expect(
      await Effect.runPromise(
        fetchUpullRPartsMakes((request) => request, PROXY),
      ),
    ).toEqual(["FORD"]);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.proxy).toContain("_session-");
  });

  test("looks up photos through the chunk's proxy", async () => {
    const requests = record(({ params }) =>
      Response.json(
        JSON.parse(
          JSON.stringify(images).replaceAll("UG072546", params.stockID ?? ""),
        ),
      ),
    );
    await Effect.runPromise(
      streamUpullRPartsInventoryWithSearch(
        {
          startCursor: {
            source: "upullrparts",
            phase: "crawl",
            location: "1",
            today: "2027-01-01",
            end: "2027-01-01",
            statePath: "directory.json",
            storesSeen: [],
          },
          loadState: async () => ({
            version: 1,
            makes: ["FORD"],
            models: { FORD: [fixture.Model] },
          }),
          onBatch: () => Effect.void,
        },
        {
          requestGate: (request) => request,
          openSearch: () =>
            Effect.succeed(() => Effect.succeed([{ ...fixture, Store: 1 }])),
          checkSpend: Effect.void,
          loadHistory: Effect.succeed(UpullRPartsHistory.empty),
          decodeVins: () => Effect.succeed(new Map()),
          proxy: PROXY,
        },
      ),
    );
    expect(requests.map((sent) => [sent.params.apiAction, sent.proxy])).toEqual(
      [["getVehicleImages", PROXY]],
    );
  });

  test.each([
    { name: "one sticky address for the chunk", ingestionProxyUrl: PROXY },
    { name: "no proxy when none is configured", ingestionProxyUrl: undefined },
  ])("the connector sends $name", async ({ ingestionProxyUrl }) => {
    const requests = record(({ params }) =>
      Response.json(params.apiAction === "getMakes" ? ["FORD"] : ["FOCUS"]),
    );
    const sessionId = await BrowserProfiles.withSession(async () => {
      await Effect.runPromise(
        streamUpullRPartsInventory({
          loadState: async () => undefined,
          onBatch: () => Effect.void,
        }).pipe(Effect.provide(configWithProxy(ingestionProxyUrl))),
      );
      return BrowserProfiles.currentSessionId();
    });
    expect(sessionId).toBeString();
    const expected = IngestionProxy.withStickySession(
      ingestionProxyUrl,
      sessionId,
    );
    expect(requests.map((sent) => [sent.params.apiAction, sent.proxy])).toEqual(
      [
        ["getMakes", expected],
        ["getModels", expected],
      ],
    );
  });
});
