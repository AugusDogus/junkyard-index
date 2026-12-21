import { expect, test } from "bun:test";
import { Predicate, type Schema } from "effect";
import {
  extractWebMcpPageContext,
  registerJunkyardWebMcp,
  type WebMcpFetch,
  type WebMcpToolDefinition,
} from "./webmcp.ts";

test("extractWebMcpPageContext extracts yard, make, and model context from Junkyard Index paths", () => {
  expect(extractWebMcpPageContext("/junkyards/california/pick-n-pull-stockton")).toEqual({
    pathname: "/junkyards/california/pick-n-pull-stockton",
    yardSlug: "pick-n-pull-stockton",
    makeSlug: null,
    modelSlug: null,
  });

  expect(extractWebMcpPageContext("/junkyards/texas/city/dallas")).toEqual({
    pathname: "/junkyards/texas/city/dallas",
    yardSlug: null,
    makeSlug: null,
    modelSlug: null,
  });

  expect(extractWebMcpPageContext("/cars/honda/civic")).toEqual({
    pathname: "/cars/honda/civic",
    yardSlug: null,
    makeSlug: "honda",
    modelSlug: "civic",
  });

  expect(extractWebMcpPageContext("/search")).toEqual({
    pathname: "/search",
    yardSlug: null,
    makeSlug: null,
    modelSlug: null,
  });
});

test("registerJunkyardWebMcp is a safe no-op when modelContext is absent", () => {
  expect(registerJunkyardWebMcp({ modelContext: null, force: true })).toBe(false);
});

test("registerJunkyardWebMcp registers structured read-only tools and delegates execution to /mcp", async () => {
  const registered: WebMcpToolDefinition[] = [];
  const calls: { url: string; body: string }[] = [];

  const fakeFetch: WebMcpFetch = async (url, init) => {
    calls.push({
      url,
      body: Predicate.isString(init.body) ? init.body : "",
    });

    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "webmcp-1",
        result: {
          structuredContent: {
            totalMatches: 4,
            vehicles: [],
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const ok = registerJunkyardWebMcp({
    force: true,
    pathname: "/junkyards/california/pick-n-pull-stockton",
    fetchImpl: fakeFetch,
    modelContext: {
      registerTool: (tool) => {
        registered.push(tool);
      },
    },
  });

  expect(ok).toBe(true);
  expect(registered.map((tool) => tool.name)).toEqual([
    "search_salvage_vehicles",
    "find_nearby_junkyards",
    "get_yard_inventory",
    "decode_salvage_vin",
  ]);

  const yardTool = registered.find((tool) => tool.name === "get_yard_inventory");
  expect(yardTool).toBeDefined();

  const output = await yardTool?.execute({ make: "Honda" });
  expect(output).toEqual({ totalMatches: 4, vehicles: [] });
  expect(calls.length).toBe(1);
  expect(calls[0]?.url).toBe("/mcp");

  const sent = JSON.parse(calls[0]?.body ?? "{}");
  expect(sent.method).toBe("tools/call");
  expect(sent.params.name).toBe("get_yard_inventory");
  expect(sent.params.arguments).toEqual({
    make: "Honda",
    yard: "pick-n-pull-stockton",
  });
});

test("registerJunkyardWebMcp pre-fills make and model on /cars/:make/:model pages", async () => {
  const registered: WebMcpToolDefinition[] = [];
  const sentArgs: Schema.Json[] = [];

  const fakeFetch: WebMcpFetch = async (_url, init) => {
    const parsed = JSON.parse(Predicate.isString(init.body) ? init.body : "{}");
    sentArgs.push(parsed.params.arguments);

    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "webmcp-2",
        result: { structuredContent: { totalMatches: 1 } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  registerJunkyardWebMcp({
    force: true,
    pathname: "/cars/toyota/4runner",
    fetchImpl: fakeFetch,
    modelContext: {
      registerTool: (tool) => {
        registered.push(tool);
      },
    },
  });

  const searchTool = registered.find((tool) => tool.name === "search_salvage_vehicles");
  await searchTool?.execute({ zip: "95215" });
  expect(sentArgs[0]).toEqual({ zip: "95215", make: "Toyota", model: "4runner" });
});
