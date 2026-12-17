import { Cookies, Headers as EffectHeaders, HttpServerResponse } from "effect/http";

type RpcHeaderEntry = readonly [string, string];

/**
 * Plain structured-clone HTTP wire payloads for Cloudflare Workers JSRPC.
 *
 * Returning a Web `Response` (with a `ReadableStream` body) over a Cloudflare
 * `WorkerEntrypoint` JSRPC method exports a server-hosted `StreamCancelerImpl`
 * without holding an `IoContext::PendingEvent` (`cloudflare/workerd#8674`),
 * causing false hang-detector cancellations (`scriptThrewException`) on the
 * callee (`Dashboard`, `Account`, `Api`). Buffering request and response bytes
 * into plain `Uint8Array` structs removes all JSRPC stream handles.
 */
export type SerializedRequest = {
  readonly url: string;
  readonly method: string;
  readonly headers: ReadonlyArray<RpcHeaderEntry>;
  readonly body: Uint8Array | null;
};

export type SerializedResponse = {
  readonly status: number;
  readonly statusText: string;
  readonly headers: ReadonlyArray<RpcHeaderEntry>;
  readonly body: Uint8Array | null;
};

const nullBodyStatuses = new Set([101, 204, 205, 304]);

function readHeaderEntries(headers: Headers): ReadonlyArray<RpcHeaderEntry> {
  const entries: RpcHeaderEntry[] = [];

  for (const [name, value] of headers.entries()) {
    if (name.toLowerCase() === "set-cookie") continue;
    entries.push([name, value]);
  }

  for (const cookie of headers.getSetCookie()) {
    entries.push(["set-cookie", cookie]);
  }

  return entries;
}

function buildHeaders(entries: ReadonlyArray<RpcHeaderEntry>): Headers {
  const headers = new Headers();

  for (const [name, value] of entries) {
    headers.append(name, value);
  }

  return headers;
}

export function serializeRequestInit(
  url: string | URL,
  options?: {
    readonly method?: string | undefined;
    readonly headers?: Headers | Record<string, string> | undefined;
    readonly body?: ArrayBuffer | Uint8Array | null | undefined;
  },
): SerializedRequest {
  const method = (options?.method ?? "GET").toUpperCase();
  const rawHeaders = options?.headers;

  const headers: ReadonlyArray<RpcHeaderEntry> =
    rawHeaders === undefined
      ? []
      : rawHeaders instanceof Headers
        ? readHeaderEntries(rawHeaders)
        : Object.entries(rawHeaders);

  const rawBody = options?.body;

  const body =
    method === "GET" || method === "HEAD" || rawBody == null
      ? null
      : rawBody instanceof Uint8Array
        ? rawBody
        : new Uint8Array(rawBody);

  return {
    url: String(url),
    method,
    headers,
    body,
  };
}

export function deserializeRequest(wire: SerializedRequest): Request {
  const body =
    wire.method === "GET" || wire.method === "HEAD" || wire.body === null
      ? null
      : new Uint8Array(wire.body);

  return new Request(wire.url, {
    method: wire.method,
    headers: buildHeaders(wire.headers),
    body,
    redirect: "manual",
  });
}

export async function serializeResponse(
  response: Response,
  options?: { readonly withoutBody?: boolean | undefined },
): Promise<SerializedResponse> {
  const headers = readHeaderEntries(response.headers);

  const omitBody =
    options?.withoutBody === true ||
    response.body === null ||
    nullBodyStatuses.has(response.status);

  if (omitBody) {
    if (response.body !== null) {
      try {
        await response.body.cancel();
      } catch {
        // Ignore stream cancellation errors when discarding an intentionally omitted body.
      }
    }

    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      body: null,
    };
  }

  const buffer = await response.arrayBuffer();

  return {
    status: response.status,
    statusText: response.statusText,
    headers,
    body: new Uint8Array(buffer),
  };
}

export function serializedResponseText(wire: SerializedResponse): string {
  return wire.body === null ? "" : new TextDecoder().decode(wire.body);
}

export function serializedResponseToWeb(wire: SerializedResponse): Response {
  const headers = buildHeaders(wire.headers);

  const body =
    wire.body === null || nullBodyStatuses.has(wire.status) ? null : new Uint8Array(wire.body);

  return new Response(body, {
    status: wire.status,
    statusText: wire.statusText,
    headers,
  });
}

export function serializedResponseToHttp(
  wire: SerializedResponse,
  extraSetCookies?: ReadonlyArray<string>,
): HttpServerResponse.HttpServerResponse {
  const nonCookieEntries: RpcHeaderEntry[] = [];
  const setCookies: string[] = [];

  for (const [name, value] of wire.headers) {
    if (name.toLowerCase() === "set-cookie") {
      setCookies.push(value);
    } else {
      nonCookieEntries.push([name, value]);
    }
  }

  if (extraSetCookies) {
    for (const cookie of extraSetCookies) setCookies.push(cookie);
  }

  const headers = EffectHeaders.fromInput(nonCookieEntries);
  const cookies = setCookies.length > 0 ? Cookies.fromSetCookie(setCookies) : undefined;

  if (wire.body === null || nullBodyStatuses.has(wire.status)) {
    return cookies
      ? HttpServerResponse.empty({
          status: wire.status,
          statusText: wire.statusText,
          headers,
          cookies,
        })
      : HttpServerResponse.empty({
          status: wire.status,
          statusText: wire.statusText,
          headers,
        });
  }

  return cookies
    ? HttpServerResponse.uint8Array(wire.body, {
        status: wire.status,
        statusText: wire.statusText,
        headers,
        cookies,
      })
    : HttpServerResponse.uint8Array(wire.body, {
        status: wire.status,
        statusText: wire.statusText,
        headers,
      });
}
