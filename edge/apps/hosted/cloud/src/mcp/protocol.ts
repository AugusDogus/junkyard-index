import { Option, Schema } from "effect";

const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const MCP_DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export const MCP_SERVER_INFO = {
  name: "junkyard-index",
  title: "Junkyard Index",
  version: "1.0.0",
  websiteUrl: "https://junkyardindex.com",
} as const;

export const MCP_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  rateLimited: -32000,
} as const;

export const JsonRpcId = Schema.Union([Schema.String, Schema.Finite, Schema.Null]);

export type JsonRpcId = typeof JsonRpcId.Type;

export const JsonRpcRequest = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(JsonRpcId),
  method: Schema.NonEmptyString,
  params: Schema.optionalKey(Schema.Json),
});

export type JsonRpcRequest = typeof JsonRpcRequest.Type;

export const InitializeParams = Schema.Struct({
  protocolVersion: Schema.optionalKey(Schema.String),
});

export const ToolCallParams = Schema.Struct({
  name: Schema.NonEmptyString,
  arguments: Schema.optionalKey(Schema.Json),
});

export const ResourceReadParams = Schema.Struct({
  uri: Schema.NonEmptyString,
});

type McpToolAnnotations = {
  readonly title: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
};

type McpToolMeta = {
  readonly ui: {
    readonly resourceUri: string;
  };
  readonly "openai/outputTemplate": string;
  readonly "openai/toolInvocation/invoking": string;
  readonly "openai/toolInvocation/invoked": string;
  readonly "openai/widgetAccessible": boolean;
};

export type McpToolDefinition = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema.JsonObject;
  readonly annotations: McpToolAnnotations;
  readonly _meta: McpToolMeta;
};

export type McpResourceDefinition = {
  readonly uri: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly mimeType: string;
  readonly _meta: Schema.JsonObject;
};

export type McpToolExecutionResult = {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent: Schema.JsonObject;
  readonly isError?: boolean;
};

export function negotiateProtocolVersion(requested: string | undefined): string {
  if (requested && MCP_PROTOCOL_VERSIONS.some((version) => version === requested)) {
    return requested;
  }

  return MCP_DEFAULT_PROTOCOL_VERSION;
}

export function decodeJsonRpcRequest(raw: Schema.Json): Option.Option<JsonRpcRequest> {
  return Schema.decodeUnknownOption(JsonRpcRequest)(raw);
}

export function jsonRpcResult(id: JsonRpcId, result: Schema.JsonObject): Schema.JsonObject {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: Schema.JsonObject,
): Schema.JsonObject {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data ? { data } : undefined),
    },
  };
}

export function mcpResponseHeaders(protocolVersion?: string) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "access-control-expose-headers": "MCP-Protocol-Version, Retry-After",
    "cache-control": "private, no-store",
    "x-robots-tag": "noindex, nofollow",
    "mcp-protocol-version": negotiateProtocolVersion(protocolVersion),
  };
}
