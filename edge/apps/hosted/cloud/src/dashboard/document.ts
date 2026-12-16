import type { DocumentContext } from "@junkyard-index/hosted-cloud-web/document";
import type server from "@junkyard-index/hosted-cloud-web/server";

export type DocumentRead = (url: string, init: { readonly method: string }) => Promise<Response>;

type HeldRead = DocumentRead & { dup?: () => HeldRead; [Symbol.dispose]?: () => void };

const searchBrowsePath = "/api/dashboard/search-browse";
const searchPagePath = "/api/dashboard/search";
const adminPath = "/api/dashboard/admin";

// SSR can request the parameter-free browse snapshot and, for eligible visits,
// the edge-preloaded initial search or admin payload for the current request.
export function readDocumentApi(
  origin: string,
  read: () => Promise<Response>,
  readSearch?: (search: string) => Promise<Response>,
  readAdmin?: () => Promise<Response>,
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
