import type { DocumentContext } from "@junkyard-index/hosted-cloud-web/document";
import type server from "@junkyard-index/hosted-cloud-web/server";
import {
  deserializeRequest,
  type SerializedRequest,
  type SerializedResponse,
  serializeResponse,
} from "../infrastructure/rpc-http.ts";

export type DocumentRead = (url: string, init: { readonly method: string }) => Promise<Response>;

export type DocumentPreloads = {
  readonly browseJson?: string | null | undefined;
  readonly searchJson?: string | undefined;
  readonly adminJson?: string | undefined;
  readonly personalInviteJson?: string | undefined;
  readonly yardPreviewJson?: string | undefined;
  readonly bountiesJson?: string | undefined;
};

type HeldRead = DocumentRead & { dup?: () => HeldRead; [Symbol.dispose]?: () => void };

const searchBrowsePath = "/api/dashboard/search-browse";
const searchPagePath = "/api/dashboard/search";
const adminPath = "/api/dashboard/admin";
const personalInvitePath = "/api/dashboard/personal-invite";
const yardPreviewPath = "/api/dashboard/yard-preview";
const bountiesPath = "/api/bounties";

// SSR can request the parameter-free browse snapshot and, for eligible visits,
// the edge-preloaded initial search, admin, personal invite, yard preview, or bounties payload.
export function readDocumentApi(
  origin: string,
  read: () => Promise<Response>,
  readSearch?: (search: string) => Promise<Response>,
  readAdmin?: () => Promise<Response>,
  readPersonalInvite?: () => Promise<Response>,
  readYardPreview?: () => Promise<Response>,
  readBounties?: () => Promise<Response>,
): DocumentRead {
  return (input, { method }) => {
    const target = URL.parse(input, origin);

    if (
      !target ||
      target.origin !== origin ||
      target.username ||
      target.password ||
      target.hash ||
      method !== "GET"
    )
      return Promise.resolve(new Response(null, { status: 404 }));

    if (target.pathname === searchBrowsePath && !target.search) return read();

    if (target.pathname === searchPagePath && readSearch) return readSearch(target.search);

    if (target.pathname === adminPath && !target.search && readAdmin) return readAdmin();

    if (target.pathname === personalInvitePath && !target.search && readPersonalInvite)
      return readPersonalInvite();

    if (target.pathname === yardPreviewPath && !target.search && readYardPreview)
      return readYardPreview();

    if (target.pathname === bountiesPath && readBounties) return readBounties();

    return Promise.resolve(new Response(null, { status: 404 }));
  };
}

export async function renderDocument(
  request: Request,
  read: HeldRead,
  loadServer: () => Promise<typeof server>,
): Promise<Response> {
  const held = read.dup?.() ?? read;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    held[Symbol.dispose]?.();
  };

  const apiFetch: DocumentContext["apiFetch"] = (input, init) => {
    const target =
      input instanceof Request
        ? new Request(input, init)
        : new Request(new URL(String(input), request.url), init);

    return held(target.url, { method: target.method });
  };

  // TanStack may request data after returning a streaming response. The
  // Cloudflare RPC stub must survive until the client drains or cancels it.
  const response = await loadServer()
    .then((server) => server.fetch(request, { context: { apiFetch } }))
    .catch((cause: unknown) => {
      release();
      throw cause;
    });

  if (response.body === null) {
    release();

    return response;
  }

  const reader = response.body.getReader();

  const body = new ReadableStream<Uint8Array>({
    pull: (controller) =>
      reader.read().then(
        (chunk) => {
          if (!chunk.done) return controller.enqueue(chunk.value);
          release();
          controller.close();
        },
        (cause: unknown) => {
          release();
          controller.error(cause);
        },
      ),
    cancel: (reason) => {
      release();

      return reader.cancel(reason);
    },
  });

  return new Response(body, response);
}

export async function renderBufferedDocument(
  wireRequest: SerializedRequest,
  preloads: DocumentPreloads,
  loadServer: () => Promise<typeof server>,
): Promise<SerializedResponse> {
  const withoutBody = wireRequest.method === "HEAD";
  const request = deserializeRequest(withoutBody ? { ...wireRequest, method: "GET" } : wireRequest);
  const origin = new URL(request.url).origin;

  const read = readDocumentApi(
    origin,
    () =>
      Promise.resolve(
        preloads.browseJson !== undefined && preloads.browseJson !== null
          ? new Response(preloads.browseJson, {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : new Response(null, { status: 503 }),
      ),
    preloads.searchJson !== undefined
      ? () =>
          Promise.resolve(
            new Response(preloads.searchJson, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
      : undefined,
    preloads.adminJson !== undefined
      ? () =>
          Promise.resolve(
            new Response(preloads.adminJson, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
      : undefined,
    preloads.personalInviteJson !== undefined
      ? () =>
          Promise.resolve(
            new Response(preloads.personalInviteJson, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
      : undefined,
    preloads.yardPreviewJson !== undefined
      ? () =>
          Promise.resolve(
            new Response(preloads.yardPreviewJson, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
      : undefined,
    preloads.bountiesJson !== undefined
      ? () =>
          Promise.resolve(
            new Response(preloads.bountiesJson, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
      : undefined,
  );

  const apiFetch: DocumentContext["apiFetch"] = (input, init) => {
    const target =
      input instanceof Request
        ? new Request(input, init)
        : new Request(new URL(String(input), request.url), init);

    return read(target.url, { method: target.method });
  };

  const srv = await loadServer();
  const response = await srv.fetch(request, { context: { apiFetch } });

  return serializeResponse(response, { withoutBody });
}
