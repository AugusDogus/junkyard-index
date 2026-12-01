import { Effect } from "effect";
import { parseStrickerCard } from "./card.ts";
import { maxBytes, readRoster, rosterClaim, sha256 } from "./roster-body.ts";

export function makeStrickerHandler() {
  let parsing = false;

  return async (request: Request) => {
    const url = new URL(request.url);
    const ready = url.pathname === "/ready";

    if (url.href.includes("?") || url.hash || (!ready && url.pathname !== "/v1/strickerauto/card"))
      return new Response(null, { status: 404 });
    const method = ready ? "GET" : "POST";

    if (request.method !== method)
      return new Response(null, { status: 405, headers: { allow: method } });

    if (ready) return Response.json({ ready: true });
    const claim = rosterClaim(request.headers);

    if (claim instanceof Response) return claim;

    if (parsing) return new Response(null, { status: 503 });
    parsing = true;

    try {
      const html = await readRoster(request, claim);
      const card = await Effect.runPromise(parseStrickerCard(html));
      const json = JSON.stringify(card);

      if (Buffer.byteLength(json) > maxBytes) return new Response(null, { status: 413 });
      const body = new TextEncoder().encode(json);

      return new Response(body, {
        headers: {
          "content-type": "application/json",
          "x-page-bytes": String(body.length),
          "x-page-sha256": sha256(body),
        },
      });
    } catch {
      // The caller owns the private artifact. Native rows and parser diagnostics stay off the wire.
      return new Response(null, { status: 422 });
    } finally {
      parsing = false;
    }
  };
}

if (import.meta.main)
  Bun.serve({
    hostname: "0.0.0.0",
    port: 8080,
    idleTimeout: 120,
    maxRequestBodySize: maxBytes,
    fetch: makeStrickerHandler(),
    error() {
      return new Response(null, { status: 400 });
    },
  });
