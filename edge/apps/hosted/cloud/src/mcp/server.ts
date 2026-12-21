import { ByteSize, Clock, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  InitializeParams,
  MCP_ERROR_CODES,
  MCP_SERVER_INFO,
  ResourceReadParams,
  ToolCallParams,
  decodeJsonRpcRequest,
  jsonRpcError,
  jsonRpcResult,
  mcpResponseHeaders,
  negotiateProtocolVersion,
} from "./protocol.ts";
import { createMcpRateLimiter, extractClientIp, type McpRateLimiter } from "./rate-limit.ts";
import { executeMcpTool, MCP_TOOLS, type McpToolDeps } from "./tools.ts";
import { MCP_RESOURCES, readMcpWidgetResource } from "./widgets.ts";

const defaultRateLimiter = createMcpRateLimiter();

export interface McpServerOptions {
  readonly rateLimiter?: McpRateLimiter;
  readonly toolDeps?: McpToolDeps;
}

export function checkMcpEdgeRateLimit(
  headers: Readonly<Record<string, string | undefined>>,
  nowMs: number,
  limiter: McpRateLimiter = defaultRateLimiter,
) {
  return limiter.check(extractClientIp(headers), "general", nowMs);
}

export const handleMcpHttpRequest = Effect.fnUntraced(function* (options: McpServerOptions = {}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const requestedProtocol = request.headers["mcp-protocol-version"];
  const headers = mcpResponseHeaders(requestedProtocol);

  if (request.method === "OPTIONS") {
    return HttpServerResponse.empty({ status: 204, headers });
  }

  if (request.method === "GET" || request.method === "HEAD") {
    return HttpServerResponse.empty({
      status: 405,
      headers: { ...headers, allow: "POST, OPTIONS" },
    });
  }

  if (request.method !== "POST") {
    return HttpServerResponse.empty({
      status: 405,
      headers: { ...headers, allow: "POST, OPTIONS" },
    });
  }

  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();

  if (contentType && contentType !== "application/json") {
    return yield* HttpServerResponse.json(
      jsonRpcError(null, MCP_ERROR_CODES.invalidRequest, "Content-Type must be application/json."),
      { status: 415, headers },
    );
  }

  const limiter = options.rateLimiter ?? defaultRateLimiter;
  const clientIp = extractClientIp(request.headers);
  const nowMs = yield* Clock.currentTimeMillis;

  const generalLimit = limiter.check(clientIp, "general", nowMs);

  if (!generalLimit.allowed) {
    return yield* HttpServerResponse.json(
      jsonRpcError(
        null,
        MCP_ERROR_CODES.rateLimited,
        "Rate limit exceeded for Junkyard Index MCP. Please slow down and retry shortly.",
        { retryAfterSeconds: generalLimit.retryAfterSeconds },
      ),
      {
        status: 429,
        headers: {
          ...headers,
          "retry-after": String(generalLimit.retryAfterSeconds),
        },
      },
    );
  }

  const rawBody = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(32)),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.option,
  );

  if (Option.isNone(rawBody)) {
    return yield* HttpServerResponse.json(
      jsonRpcError(null, MCP_ERROR_CODES.parseError, "Invalid JSON payload."),
      { status: 400, headers },
    );
  }

  const rpc = decodeJsonRpcRequest(rawBody.value);

  if (Option.isNone(rpc)) {
    return yield* HttpServerResponse.json(
      jsonRpcError(null, MCP_ERROR_CODES.invalidRequest, "Invalid JSON-RPC 2.0 request."),
      { status: 400, headers },
    );
  }

  const { id, method, params } = rpc.value;

  // JSON-RPC notifications have no id and receive 202 Accepted per MCP Streamable HTTP.
  if (id === undefined) {
    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return HttpServerResponse.empty({ status: 202, headers });
    }

    return yield* HttpServerResponse.json(
      jsonRpcError(null, MCP_ERROR_CODES.invalidRequest, "Requests must include a JSON-RPC id."),
      { status: 400, headers },
    );
  }

  if (method === "initialize") {
    const initParams = params
      ? Schema.decodeUnknownOption(InitializeParams)(params)
      : Option.none();

    const negotiated = negotiateProtocolVersion(
      Option.isSome(initParams) ? initParams.value.protocolVersion : requestedProtocol,
    );

    return yield* HttpServerResponse.json(
      jsonRpcResult(id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          "Use Junkyard Index tools to search live salvage yard donor vehicles, find nearby u-pull-it and full-service junkyards, browse specific yard inventory, or decode a 17-character VIN to check live salvage matches.",
      }),
      { status: 200, headers: mcpResponseHeaders(negotiated) },
    );
  }

  if (method === "ping") {
    return yield* HttpServerResponse.json(jsonRpcResult(id, {}), { status: 200, headers });
  }

  if (method === "tools/list") {
    return yield* HttpServerResponse.json(
      jsonRpcResult(id, {
        tools: MCP_TOOLS.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
          _meta: tool._meta,
        })),
      }),
      { status: 200, headers },
    );
  }

  if (method === "resources/list") {
    return yield* HttpServerResponse.json(
      jsonRpcResult(id, {
        resources: MCP_RESOURCES.map((resource) => ({
          uri: resource.uri,
          name: resource.name,
          title: resource.title,
          description: resource.description,
          mimeType: resource.mimeType,
          _meta: resource._meta,
        })),
      }),
      { status: 200, headers },
    );
  }

  if (method === "resources/templates/list") {
    return yield* HttpServerResponse.json(jsonRpcResult(id, { resourceTemplates: [] }), {
      status: 200,
      headers,
    });
  }

  if (method === "prompts/list") {
    return yield* HttpServerResponse.json(jsonRpcResult(id, { prompts: [] }), {
      status: 200,
      headers,
    });
  }

  if (method === "resources/read") {
    const readParams = params
      ? Schema.decodeUnknownOption(ResourceReadParams)(params)
      : Option.none();

    if (Option.isNone(readParams)) {
      return yield* HttpServerResponse.json(
        jsonRpcError(id, MCP_ERROR_CODES.invalidParams, "Missing resource uri."),
        { status: 200, headers },
      );
    }

    const resource = readMcpWidgetResource(readParams.value.uri);

    if (!resource) {
      return yield* HttpServerResponse.json(
        jsonRpcError(
          id,
          MCP_ERROR_CODES.invalidParams,
          `Unknown MCP resource URI: ${readParams.value.uri}`,
        ),
        { status: 200, headers },
      );
    }

    return yield* HttpServerResponse.json(
      jsonRpcResult(id, {
        contents: [
          {
            uri: resource.uri,
            mimeType: resource.mimeType,
            text: resource.text,
            _meta: resource._meta,
          },
        ],
      }),
      { status: 200, headers },
    );
  }

  if (method === "tools/call") {
    const callLimit = limiter.check(clientIp, "tool_call", nowMs);

    if (!callLimit.allowed) {
      return yield* HttpServerResponse.json(
        jsonRpcError(
          id,
          MCP_ERROR_CODES.rateLimited,
          "Tool call rate limit exceeded. Please wait before issuing more Junkyard Index queries.",
          { retryAfterSeconds: callLimit.retryAfterSeconds },
        ),
        {
          status: 429,
          headers: {
            ...headers,
            "retry-after": String(callLimit.retryAfterSeconds),
          },
        },
      );
    }

    const callParams = params ? Schema.decodeUnknownOption(ToolCallParams)(params) : Option.none();

    if (Option.isNone(callParams)) {
      return yield* HttpServerResponse.json(
        jsonRpcError(id, MCP_ERROR_CODES.invalidParams, "Missing tool name in tools/call."),
        { status: 200, headers },
      );
    }

    const outcome = yield* executeMcpTool(
      callParams.value.name,
      callParams.value.arguments,
      options.toolDeps,
    );

    if (outcome === null) {
      return yield* HttpServerResponse.json(
        jsonRpcError(id, MCP_ERROR_CODES.methodNotFound, `Unknown tool: ${callParams.value.name}`),
        { status: 200, headers },
      );
    }

    return yield* HttpServerResponse.json(
      jsonRpcResult(id, {
        content: [...outcome.content],
        structuredContent: outcome.structuredContent,
        ...("isError" in outcome && outcome.isError ? { isError: true } : undefined),
      }),
      { status: 200, headers },
    );
  }

  return yield* HttpServerResponse.json(
    jsonRpcError(id, MCP_ERROR_CODES.methodNotFound, `Unsupported MCP method: ${method}`),
    { status: 200, headers },
  );
});
