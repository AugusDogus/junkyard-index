import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Layer } from "effect";
import { ALLIED_CONTRACT } from "./allied-configuration";
import { AVIATION_ROOT } from "./aviation-yard-metadata";
import { CALTON_ROOT } from "./calton-contract";
import { CENTRAL_ROOT } from "./central-yard-metadata";
import { CHAZ_ROOT } from "./chaz-yard-metadata";
import { JIMSIMPORT_OWNER } from "./jimsimport-yard-metadata";
import { SCOTTS_ROOT } from "./scotts-yard-metadata";
import { alliedProxyTransport } from "./allied-client";
import { streamAlliedInventoryFromProvider } from "./allied-connector";
import { fetchAviationPage } from "./aviation-client";
import { BoatReaderConfig } from "./boat-reader";
import { readCaltonPage } from "./calton-client";
import { fetchCentralPage } from "./central-client";
import { fetchChazPage } from "./chaz-client";
import { streamCitymotorsInventory } from "./citymotors-connector";
import { Config, Database } from "./context";
import { fetchCrawlDocument } from "./crawl-traffic";
import { DocumentTransport } from "./document-transport";
import { IngestionProxy } from "./ingestion-proxy";
import { readJimsimportPage } from "./jimsimport-client";
import { northwestProxyTransport } from "./northwest-client";
import { streamNorthwestInventory } from "./northwest-connector";
import { fetchScottsPage } from "./scotts-client";
import { six03ProxyTransport } from "./six03-client";
import { streamSix03Inventory } from "./six03-connector";
import { readVinplusControl } from "./vinplus-client";
import { VINPLUS_API } from "./vinplus-configuration";

const BLANKS = ["", "   ", " \n\t"];
const URL_UNDER_TEST = "https://yard.invalid/inventory";

const directFetch = () =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response("direct"), {
      preconnect: () => undefined,
    }),
  );

const previousProxy = process.env.INGESTION_PROXY_URL;
let fetched: ReturnType<typeof directFetch>;

beforeEach(() => {
  fetched = directFetch();
});

afterEach(() => {
  fetched.mockRestore();
  if (previousProxy === undefined) delete process.env.INGESTION_PROXY_URL;
  else process.env.INGESTION_PROXY_URL = previousProxy;
});

describe("the shared blank proxy rule", () => {
  test("unset stays unset and a blank value stays blank", () => {
    expect(IngestionProxy.fromEnv({})).toBeUndefined();
    expect(IngestionProxy.forRequest(undefined)).toBeUndefined();
    for (const blank of BLANKS) {
      expect(IngestionProxy.fromEnv({ INGESTION_PROXY_URL: blank })).toBe("");
      expect(IngestionProxy.withStickySession(blank, "abcd1234")).toBe("");
      expect(IngestionProxy.rotateStickySession(blank)).toBe("");
      expect(() => IngestionProxy.forRequest(blank)).toThrow("set but blank");
      expect(() => IngestionProxy.requestInit({}, blank)).toThrow(
        "set but blank",
      );
    }
  });

  test("unset still reads directly", async () => {
    await fetchCrawlDocument(URL_UNDER_TEST, {});
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  test.each(BLANKS)("proxy %j sends nothing", async (blank) => {
    const sends = [
      () => fetchCrawlDocument(URL_UNDER_TEST, {}, undefined, blank),
      ...[
        DocumentTransport.proxied(blank),
        Effect.runSync(alliedProxyTransport(blank).open),
        Effect.runSync(northwestProxyTransport(blank).open),
        Effect.runSync(six03ProxyTransport(blank).open),
      ].map((send) => () => {
        const signal = new AbortController().signal;
        return send(URL_UNDER_TEST, { signal, headers: {} });
      }),
    ];
    for (const send of sends)
      await expect(send()).rejects.toThrow("set but blank");
    expect(fetched).not.toHaveBeenCalled();
  });

  test.each(BLANKS)("Boat is unconfigured with proxy %j", (blank) => {
    expect(
      BoatReaderConfig.fromEnv({
        BOAT_API_KEY: "key",
        BOAT_READER_SANDBOX_ID: "bx_test",
        BOAT_READER_TOKEN: "token",
        INGESTION_PROXY_URL: blank,
      }),
    ).toBeNull();
  });
});

const clients = [
  ["aviation", () => Effect.runPromiseExit(fetchAviationPage(AVIATION_ROOT))],
  ["calton", () => Effect.runPromiseExit(readCaltonPage(CALTON_ROOT))],
  ["central", () => Effect.runPromiseExit(fetchCentralPage(CENTRAL_ROOT))],
  ["chaz", () => Effect.runPromiseExit(fetchChazPage(CHAZ_ROOT))],
  [
    "jimsimport",
    () => Effect.runPromiseExit(readJimsimportPage(JIMSIMPORT_OWNER)),
  ],
  ["scotts", () => Effect.runPromiseExit(fetchScottsPage(SCOTTS_ROOT))],
  [
    "vinplus",
    () =>
      Effect.runPromiseExit(
        readVinplusControl(
          {
            url: VINPLUS_API + "/api/vehicle-groups",
            mime: "application/json",
            body: null,
          },
          (request) => request,
        ),
      ),
  ],
] as const;

describe("clients that read INGESTION_PROXY_URL themselves", () => {
  test.each(clients)(
    "%s reads when unset and sends nothing when blank",
    async (_name, read) => {
      // The unset read proves this URL reaches the network at all.
      delete process.env.INGESTION_PROXY_URL;
      await read();
      expect(fetched).toHaveBeenCalled();
      fetched.mockClear();
      process.env.INGESTION_PROXY_URL = "   ";
      expect((await read())._tag).toBe("Failure");
      expect(fetched).not.toHaveBeenCalled();
    },
    30_000,
  );
});

const configWithBlankProxy = Layer.mergeAll(
  Layer.succeed(Config, {
    betterStackHeartbeatUrl: undefined,
    // Without browser keys, opening a remote session fails the chunk.
    hyperbrowserApiKey: "",
    kernelApiKey: undefined,
    ingestionProxyUrl: "  \n",
  }),
  Layer.succeed(Database, null),
);

const options = { onBatch: () => Effect.void };
const run = <A, E>(stream: Effect.Effect<A, E, Config | Database>) =>
  Effect.runPromiseExit(stream.pipe(Effect.provide(configWithBlankProxy)));
const connectors = [
  [
    "allied",
    () =>
      run(
        streamAlliedInventoryFromProvider({
          ...options,
          contract: ALLIED_CONTRACT,
          previousUniqueInventory: null,
        }),
      ),
  ],
  ["northwest", () => run(streamNorthwestInventory(options))],
  ["six03", () => run(streamSix03Inventory(options))],
  ["citymotors", () => run(streamCitymotorsInventory(options))],
] as const;

describe("connectors with a browser fallback never read a site directly", () => {
  test.each(connectors)("%s asks for a browser", async (_name, stream) => {
    const browser = spyOn(DocumentTransport, "acquireBrowser");
    try {
      expect((await stream())._tag).toBe("Failure");
      expect(browser).toHaveBeenCalledTimes(1);
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      browser.mockRestore();
    }
  });
});
