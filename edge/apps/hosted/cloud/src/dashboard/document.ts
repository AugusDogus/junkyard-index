type DocumentRead = (url: string, init: { readonly method: string }) => Promise<Response>;

type HeldRead = DocumentRead & { dup?: () => HeldRead; [Symbol.dispose]?: () => void };

type ApiFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type DocumentServer = {
  fetch(request: Request, options: { context: { apiFetch: ApiFetch } }): Promise<Response>;
};

const searchBrowsePath = "/api/dashboard/search-browse";

// Keep the oracle bearer on the ingress Worker. The SSR document and hydrated
// client receive only the response of this read, never the service credentials.
export function readDocumentApi(
  origin: string,
  authorization: string,
  api: { fetch(request: Request): Promise<Response> },
): DocumentRead {
  return (input, { method }) => {
    const target = URL.parse(input, origin);

    if (
      !target ||
      target.origin !== origin ||
      target.username ||
      target.password ||
      target.pathname !== searchBrowsePath ||
      target.search ||
      target.hash ||
      method !== "GET"
    )
      return Promise.resolve(new Response(null, { status: 404 }));

    return api.fetch(new Request(target, { headers: { authorization }, redirect: "manual" }));
  };
}

export async function renderDocument(
  request: Request,
  read: HeldRead,
  loadServer: () => Promise<DocumentServer>,
): Promise<Response> {
  const held = read.dup?.() ?? read;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    held[Symbol.dispose]?.();
  };

  const apiFetch: ApiFetch = (input, init) => {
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
