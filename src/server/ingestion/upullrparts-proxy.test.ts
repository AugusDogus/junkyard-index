import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Layer } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { Config, Database } from "./context";
import images from "./fixtures/upullrparts-images.json";
import fixture from "./fixtures/upullrparts-vehicle.json";
import { IngestionProxy } from "./ingestion-proxy";
import {
  fetchUpullRPartsMakes,
  fetchUpullRPartsVehicles,
} from "./upullrparts-client";
import {
  makeUpullRPartsTokenSearch,
  streamUpullRPartsInventory,
  streamUpullRPartsInventoryWithSearch,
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
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(Config, {
                betterStackHeartbeatUrl: undefined,
                hyperbrowserApiKey: "",
                kernelApiKey: undefined,
                ingestionProxyUrl,
              }),
              Layer.succeed(Database, null),
            ),
          ),
        ),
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
