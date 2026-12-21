import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Predicate } from "effect";
import {
  classifyPublicRouteGroup,
  detectAiCrawler,
  detectMcpClientHint,
  extractMcpTelemetryProbe,
  recordAiCrawlerHit,
  recordMcpRequestTelemetry,
} from "./ai-telemetry.ts";

test("detectAiCrawler matches ChatGPT, Claude, and Perplexity crawlers", () => {
  expect(detectAiCrawler("Mozilla/5.0 AppleWebKit/537.36 (compatible; OAI-SearchBot/1.0)")).toBe(
    "OAI-SearchBot",
  );
  expect(detectAiCrawler("Mozilla/5.0 (compatible; ChatGPT-User/1.0)")).toBe("ChatGPT-User");
  expect(detectAiCrawler("Claude-SearchBot/1.0")).toBe("Claude-SearchBot");
  expect(detectAiCrawler("ClaudeBot/1.0")).toBe("ClaudeBot");
  expect(detectAiCrawler("PerplexityBot/1.0")).toBe("PerplexityBot");
  expect(detectAiCrawler("Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0")).toBeNull();
});

test("classifyPublicRouteGroup groups inventory, comparison, and guide paths without query strings", () => {
  expect(classifyPublicRouteGroup("/")).toBe("home");
  expect(classifyPublicRouteGroup("/search")).toBe("search");
  expect(classifyPublicRouteGroup("/cars/honda/civic")).toBe("model");
  expect(classifyPublicRouteGroup("/cars/honda")).toBe("make");
  expect(classifyPublicRouteGroup("/junkyards/california/pick-n-pull-stockton")).toBe("yard");
  expect(classifyPublicRouteGroup("/junkyards/texas/city/dallas")).toBe("city");
  expect(classifyPublicRouteGroup("/junkyards/texas")).toBe("state");
  expect(classifyPublicRouteGroup("/compare/row52-vs-junkyard-index")).toBe("compare");
  expect(classifyPublicRouteGroup("/guides/salvage-yard-arrival-alerts")).toBe("guide");
  expect(classifyPublicRouteGroup("/bounties")).toBe("bounties");
  expect(classifyPublicRouteGroup("/llms.txt")).toBe("llms");
});

test("extractMcpTelemetryProbe extracts method and tool name safely", () => {
  expect(
    extractMcpTelemetryProbe(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_salvage_vehicles", arguments: { zip: "95215" } },
      }),
    ),
  ).toEqual({
    method: "tools/call",
    toolName: "search_salvage_vehicles",
  });

  expect(extractMcpTelemetryProbe("{bad")).toEqual({
    method: "invalid_json",
    toolName: null,
  });
});

test("detectMcpClientHint classifies caller without retaining raw headers", () => {
  expect(detectMcpClientHint("OpenAI-ChatGPT-Connector/1.0")).toBe("chatgpt");
  expect(detectMcpClientHint("Claude-Desktop/1.2")).toBe("claude");
  expect(detectMcpClientHint("Cursor/0.50")).toBe("cursor");
  expect(detectMcpClientHint("unknown-client")).toBe("other");
});

test("recordAiCrawlerHit and recordMcpRequestTelemetry send PII-free events to PostHog when configured", async () => {
  const sentBodies: string[] = [];

  const fakeFetch = async (_url: string, init: RequestInit) => {
    if (Predicate.isString(init.body)) {
      sentBodies.push(init.body);
    }

    return new Response("ok", { status: 200 });
  };

  const settings = JSON.stringify({
    environment: "verification",
    host: "http://127.0.0.1:8123",
    token: "phc_testlocal",
    release: "test-sha",
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* recordAiCrawlerHit(
        { bot: "OAI-SearchBot", pathname: "/cars/honda/civic", status: 200 },
        fakeFetch,
      );

      yield* recordMcpRequestTelemetry(
        {
          method: "tools/call",
          toolName: "search_salvage_vehicles",
          status: 200,
          rateLimited: false,
          userAgent: "ChatGPT-User/1.0",
        },
        fakeFetch,
      );
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ JUNKYARD_BUYER_POSTHOG: settings })),
      ),
    ),
  );

  expect(sentBodies.length).toBe(2);

  const crawlerEvent = JSON.parse(sentBodies[0] ?? "{}").batch[0];
  expect(crawlerEvent.event).toBe("ai_crawler_hit");
  expect(crawlerEvent.properties.bot).toBe("OAI-SearchBot");
  expect(crawlerEvent.properties.route_group).toBe("model");
  expect(crawlerEvent.properties.$ip).toBeNull();
  expect(crawlerEvent.properties.$process_person_profile).toBe(false);

  const mcpEvent = JSON.parse(sentBodies[1] ?? "{}").batch[0];
  expect(mcpEvent.event).toBe("mcp_request");
  expect(mcpEvent.properties.mcp_method).toBe("tools/call");
  expect(mcpEvent.properties.mcp_tool).toBe("search_salvage_vehicles");
  expect(mcpEvent.properties.client_hint).toBe("chatgpt");
  expect(mcpEvent.properties.$ip).toBeNull();
});
