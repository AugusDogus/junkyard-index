import { Config, Effect, Option, Schema } from "effect";
import { PostHogSettings } from "./posthog-settings.ts";

type AiCrawlerName =
  | "OAI-SearchBot"
  | "ChatGPT-User"
  | "Claude-SearchBot"
  | "ClaudeBot"
  | "PerplexityBot"
  | "Google-Extended"
  | "Applebot-Extended"
  | "DuckAssistBot";

type PublicRouteGroup =
  | "home"
  | "search"
  | "yard"
  | "make"
  | "model"
  | "city"
  | "state"
  | "chain"
  | "compare"
  | "guide"
  | "bounties"
  | "pricing"
  | "llms"
  | "robots"
  | "sitemap"
  | "other";

type McpClientHint = "chatgpt" | "openai" | "claude" | "cursor" | "opencode" | "browser" | "other";

const AI_CRAWLER_PATTERNS: readonly (readonly [AiCrawlerName, RegExp])[] = [
  ["OAI-SearchBot", /OAI-SearchBot/iu],
  ["ChatGPT-User", /ChatGPT-User/iu],
  ["Claude-SearchBot", /Claude-SearchBot/iu],
  ["ClaudeBot", /ClaudeBot/iu],
  ["PerplexityBot", /PerplexityBot/iu],
  ["Google-Extended", /Google-Extended/iu],
  ["Applebot-Extended", /Applebot-Extended/iu],
  ["DuckAssistBot", /DuckAssistBot/iu],
];

const McpBodyProbe = Schema.Struct({
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
    }),
  ),
});

const decodeMcpBodyProbe = Schema.decodeUnknownOption(Schema.fromJsonString(McpBodyProbe));

class TelemetryCaptureFailed extends Schema.TaggedError<TelemetryCaptureFailed>()(
  "AiTelemetryCaptureFailed",
  {},
) {}

export function detectAiCrawler(userAgent: string | undefined): AiCrawlerName | null {
  const ua = userAgent?.trim();

  if (!ua) return null;

  for (const [name, pattern] of AI_CRAWLER_PATTERNS) {
    if (pattern.test(ua)) return name;
  }

  return null;
}

export function detectMcpClientHint(userAgent: string | undefined): McpClientHint {
  const ua = userAgent?.trim() ?? "";

  if (/ChatGPT/iu.test(ua)) return "chatgpt";

  if (/OpenAI/iu.test(ua)) return "openai";

  if (/Claude|Anthropic/iu.test(ua)) return "claude";

  if (/Cursor/iu.test(ua)) return "cursor";

  if (/OpenCode/iu.test(ua)) return "opencode";

  if (/Mozilla\/5\.0/iu.test(ua)) return "browser";

  return "other";
}

export function classifyPublicRouteGroup(pathname: string): PublicRouteGroup {
  if (pathname === "/" || pathname === "/home") return "home";

  if (pathname === "/search") return "search";

  if (pathname === "/pricing") return "pricing";

  if (pathname === "/bounties" || pathname === "/parts-puller") return "bounties";

  if (pathname === "/llms.txt") return "llms";

  if (pathname === "/robots.txt") return "robots";

  if (
    pathname.endsWith("/sitemap.xml") ||
    pathname.endsWith("/sitemap-makes.xml") ||
    pathname === "/sitemap.xml"
  ) {
    return "sitemap";
  }

  if (pathname.startsWith("/compare/")) return "compare";

  if (pathname === "/guides" || pathname.startsWith("/guides/")) return "guide";

  if (pathname === "/chains" || pathname.startsWith("/chains/")) return "chain";

  if (/^\/cars\/[^/]+\/[^/]+$/u.test(pathname)) return "model";

  if (pathname === "/cars" || /^\/cars\/[^/]+$/u.test(pathname)) return "make";

  if (/^\/junkyards\/[^/]+\/city\/[^/]+$/u.test(pathname)) return "city";

  if (/^\/junkyards\/[^/]+\/[^/]+/u.test(pathname)) return "yard";

  if (pathname === "/junkyards" || /^\/junkyards\/[^/]+$/u.test(pathname)) return "state";

  return "other";
}

export function extractMcpTelemetryProbe(bodyText: string) {
  const parsed = decodeMcpBodyProbe(bodyText);

  if (Option.isNone(parsed)) {
    return { method: "invalid_json", toolName: null };
  }

  const method = parsed.value.method?.trim().slice(0, 64) || "unknown";

  const toolName =
    method === "tools/call" ? (parsed.value.params?.name?.trim().slice(0, 64) ?? null) : null;

  return { method, toolName };
}

const sendPostHogServerEvent = Effect.fnUntraced(function* (
  event: "ai_crawler_hit" | "mcp_request",
  properties: Schema.JsonObject,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const raw = yield* Config.String("JUNKYARD_BUYER_POSTHOG").pipe(Config.option);

  if (Option.isNone(raw)) return false;

  const settings = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PostHogSettings))(
    raw.value,
  ).pipe(Effect.option);

  if (Option.isNone(settings)) return false;

  return yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetchImpl(settings.value.host + "/batch/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
        body: JSON.stringify({
          api_key: settings.value.token,
          batch: [
            {
              event,
              distinct_id: crypto.randomUUID(),
              properties: {
                ...properties,
                environment: settings.value.environment,
                release: settings.value.release,
                $process_person_profile: false,
                $ip: null,
              },
            },
          ],
        }),
      });

      await response.body?.cancel();

      return response.ok;
    },
    catch: () => new TelemetryCaptureFailed(),
  }).pipe(Effect.orElseSucceed(() => false));
});

export const recordAiCrawlerHit = Effect.fnUntraced(function* (
  input: {
    readonly bot: AiCrawlerName;
    readonly pathname: string;
    readonly status: number;
  },
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
) {
  const routeGroup = classifyPublicRouteGroup(input.pathname);

  yield* Effect.logInfo("ai_crawler_hit", {
    bot: input.bot,
    routeGroup,
    status: input.status,
  });

  yield* sendPostHogServerEvent(
    "ai_crawler_hit",
    {
      bot: input.bot,
      route_group: routeGroup,
      status: input.status,
    },
    fetchImpl,
  );
});

export const recordMcpRequestTelemetry = Effect.fnUntraced(function* (
  input: {
    readonly method: string;
    readonly toolName: string | null;
    readonly status: number;
    readonly rateLimited: boolean;
    readonly userAgent: string | undefined;
  },
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
) {
  const clientHint = detectMcpClientHint(input.userAgent);

  yield* Effect.logInfo("mcp_request", {
    method: input.method,
    toolName: input.toolName,
    status: input.status,
    rateLimited: input.rateLimited,
    clientHint,
  });

  yield* sendPostHogServerEvent(
    "mcp_request",
    {
      mcp_method: input.method,
      ...(input.toolName ? { mcp_tool: input.toolName } : undefined),
      status: input.status,
      rate_limited: input.rateLimited,
      client_hint: clientHint,
    },
    fetchImpl,
  );
});
