import { Option, Predicate, Schema } from "effect";

export interface WebMcpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema.JsonObject;
  readonly readOnlyHint: boolean;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
  };
  readonly execute: (input: Schema.JsonObject) => Promise<Schema.JsonObject>;
}

export interface WebModelContext {
  readonly registerTool: (tool: WebMcpToolDefinition) => void | Promise<void>;
  readonly unregisterTool?: (name: string) => void | Promise<void>;
}

export interface WebMcpPageContext {
  readonly pathname: string;
  readonly yardSlug: string | null;
  readonly makeSlug: string | null;
  readonly modelSlug: string | null;
}

const McpRpcResponse = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      structuredContent: Schema.optionalKey(Schema.Json),
      content: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            type: Schema.String,
            text: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
      isError: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Finite,
      message: Schema.String,
    }),
  ),
});

const decodeMcpRpcResponse = Schema.decodeUnknownOption(McpRpcResponse);

const ModelContextSchema = Schema.declare(
  (value): value is WebModelContext =>
    Predicate.isObject(value) &&
    Predicate.hasProperty(value, "registerTool") &&
    Predicate.isFunction(value.registerTool),
);

const ModelContextHost = Schema.Struct({
  modelContext: ModelContextSchema,
});

const decodeModelContextHost = Schema.decodeUnknownOption(ModelContextHost);

function readHostModelContext(): WebModelContext | null {
  if ("navigator" in globalThis) {
    const navHost = decodeModelContextHost(globalThis.navigator);

    if (Option.isSome(navHost)) return navHost.value.modelContext;
  }

  if ("document" in globalThis) {
    const docHost = decodeModelContextHost(globalThis.document);

    if (Option.isSome(docHost)) return docHost.value.modelContext;
  }

  return null;
}

export function extractWebMcpPageContext(pathname: string): WebMcpPageContext {
  const yardMatch = /^\/junkyards\/[a-z0-9-]+\/([a-z0-9-]+)(?:\/|$)/u.exec(pathname);

  const yardSlug =
    yardMatch?.[1] && yardMatch[1] !== "city" && yardMatch[1] !== "sitemap.xml"
      ? yardMatch[1]
      : null;

  const modelMatch = /^\/cars\/([a-z0-9-]+)\/([a-z0-9-]+)(?:\/|$)/u.exec(pathname);
  const makeOnlyMatch = /^\/cars\/([a-z0-9-]+)(?:\/|$)/u.exec(pathname);

  const makeSlug =
    modelMatch?.[1] ??
    (makeOnlyMatch?.[1] && makeOnlyMatch[1] !== "sitemap.xml" ? makeOnlyMatch[1] : null);

  const modelSlug = modelMatch?.[2] ?? null;

  return {
    pathname,
    yardSlug,
    makeSlug,
    modelSlug,
  };
}

function slugToLabel(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function isJsonObjectValue(value: Schema.Json | undefined): value is Schema.JsonObject {
  return Predicate.isObject(value) && !Array.isArray(value);
}

export type WebMcpFetch = (url: string, init: RequestInit) => Promise<Response>;

async function invokeRemoteMcpTool(
  fetchImpl: WebMcpFetch,
  endpoint: string,
  name: string,
  args: Schema.JsonObject,
): Promise<Schema.JsonObject> {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    credentials: "omit",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `webmcp-${Date.now()}`,
      method: "tools/call",
      params: {
        name,
        arguments: args,
      },
    }),
  });

  if (!response.ok) {
    return {
      isError: true,
      error: `Junkyard Index MCP returned HTTP ${response.status}.`,
    };
  }

  const parsed = decodeMcpRpcResponse(await response.json());

  if (Option.isNone(parsed)) {
    return {
      isError: true,
      error: "Unexpected response from Junkyard Index MCP.",
    };
  }

  if (parsed.value.error) {
    return {
      isError: true,
      error: parsed.value.error.message,
    };
  }

  const structured = parsed.value.result?.structuredContent;

  if (isJsonObjectValue(structured)) {
    return structured;
  }

  const text = parsed.value.result?.content?.[0]?.text ?? "No results returned.";

  return { text };
}

export function buildWebMcpTools(options: {
  readonly pathname: string;
  readonly endpoint?: string | undefined;
  readonly fetchImpl?: WebMcpFetch | undefined;
}): readonly WebMcpToolDefinition[] {
  const endpoint = options.endpoint ?? "/mcp";
  const fetchImpl = options.fetchImpl ?? fetch;
  const page = extractWebMcpPageContext(options.pathname);

  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  } as const;

  const yardHint = page.yardSlug
    ? ` Defaults to the current yard (${page.yardSlug}) if yard is omitted.`
    : "";

  const modelHint =
    page.makeSlug && page.modelSlug
      ? ` Defaults to ${slugToLabel(page.makeSlug)} ${slugToLabel(page.modelSlug)} on this page if no query, make, or model is supplied.`
      : page.makeSlug
        ? ` Defaults to ${slugToLabel(page.makeSlug)} on this page if no query or make is supplied.`
        : "";

  return [
    {
      name: "search_salvage_vehicles",
      title: "Search Salvage Yard Vehicles",
      description:
        "Search live donor vehicles across 450+ u-pull-it and full-service salvage yards by year, make, model, ZIP code, radius, drivetrain, transmission, engine, or trim." +
        modelHint,
      readOnlyHint: true,
      annotations: readOnly,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", description: "Vehicle search terms such as 'Honda Civic'." },
          make: { type: "string", description: "Make filter such as Honda or Ford." },
          model: { type: "string", description: "Model filter such as Civic or F-150." },
          year: { type: "integer", minimum: 1950, maximum: 2030 },
          min_year: { type: "integer", minimum: 1950, maximum: 2030 },
          max_year: { type: "integer", minimum: 1950, maximum: 2030 },
          zip: { type: "string", pattern: "^[0-9]{5}$" },
          radius_miles: { type: "integer", minimum: 10, maximum: 500 },
          state: { type: "string", minLength: 2, maxLength: 2 },
          drivetrain: { type: "string" },
          transmission: { type: "string" },
          engine: { type: "string" },
          trim: { type: "string" },
          yard_type: { type: "string", enum: ["self_service", "full_service", "all"] },
          sort: { type: "string", enum: ["newest", "distance", "year_desc", "year_asc"] },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
      execute: (input) => {
        const defaults =
          !input.query && !input.make && !input.model
            ? {
                ...(page.makeSlug ? { make: slugToLabel(page.makeSlug) } : undefined),
                ...(page.modelSlug ? { model: slugToLabel(page.modelSlug) } : undefined),
              }
            : undefined;

        const merged: Schema.JsonObject = defaults ? { ...input, ...defaults } : input;

        return invokeRemoteMcpTool(fetchImpl, endpoint, "search_salvage_vehicles", merged);
      },
    },
    {
      name: "find_nearby_junkyards",
      title: "Find Nearby Junkyards",
      description:
        "Find nearby self-service u-pull-it and full-service salvage yards by 5-digit US ZIP code, city, or state with live vehicle counts and distances.",
      readOnlyHint: true,
      annotations: readOnly,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          zip: { type: "string", pattern: "^[0-9]{5}$" },
          city: { type: "string" },
          state: { type: "string" },
          radius_miles: { type: "integer", minimum: 10, maximum: 500 },
          yard_type: { type: "string", enum: ["self_service", "full_service", "all"] },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
      execute: (input) => invokeRemoteMcpTool(fetchImpl, endpoint, "find_nearby_junkyards", input),
    },
    {
      name: "get_yard_inventory",
      title: "Browse Salvage Yard Inventory",
      description:
        "Browse live vehicle inventory at a specific salvage yard by yard slug or name with optional make, model, and year filters." +
        yardHint,
      readOnlyHint: true,
      annotations: readOnly,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        ...(page.yardSlug ? undefined : { required: ["yard"] }),
        properties: {
          yard: { type: "string", description: "Yard slug or yard name." },
          make: { type: "string" },
          model: { type: "string" },
          year: { type: "integer", minimum: 1950, maximum: 2030 },
          min_year: { type: "integer", minimum: 1950, maximum: 2030 },
          max_year: { type: "integer", minimum: 1950, maximum: 2030 },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
      execute: (input) => {
        const merged: Schema.JsonObject =
          !input.yard && page.yardSlug ? { ...input, yard: page.yardSlug } : input;

        return invokeRemoteMcpTool(fetchImpl, endpoint, "get_yard_inventory", merged);
      },
    },
    {
      name: "decode_salvage_vin",
      title: "Decode Vehicle VIN & Match Donors",
      description:
        "Decode a 17-character vehicle VIN into Year, Make, Model, Trim, Drivetrain, Engine, and Transmission specs and count matching live donor cars in salvage yards.",
      readOnlyHint: true,
      annotations: readOnly,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["vin"],
        properties: {
          vin: { type: "string", minLength: 17, maxLength: 24 },
          zip: { type: "string", pattern: "^[0-9]{5}$" },
          radius_miles: { type: "integer", minimum: 10, maximum: 500 },
        },
      },
      execute: (input) => invokeRemoteMcpTool(fetchImpl, endpoint, "decode_salvage_vin", input),
    },
  ];
}

let registered = false;

export function registerJunkyardWebMcp(options?: {
  readonly modelContext?: WebModelContext | null;
  readonly pathname?: string;
  readonly endpoint?: string;
  readonly fetchImpl?: WebMcpFetch;
  readonly force?: boolean;
}): boolean {
  if (registered && !options?.force) return false;

  const hostContext =
    options?.modelContext !== undefined ? options.modelContext : readHostModelContext();

  if (!hostContext) return false;

  const pathname =
    options?.pathname ?? ("location" in globalThis ? globalThis.location.pathname : "/");

  const tools = buildWebMcpTools({
    pathname,
    endpoint: options?.endpoint,
    fetchImpl: options?.fetchImpl,
  });

  if (!options?.force) registered = true;

  for (const tool of tools) {
    try {
      const result = hostContext.registerTool(tool);

      if (result && Predicate.hasProperty(result, "catch") && Predicate.isFunction(result.catch)) {
        void result.catch(() => undefined);
      }
    } catch {
      // Ignore individual tool registration errors so standard browsing is never affected.
    }
  }

  return true;
}
