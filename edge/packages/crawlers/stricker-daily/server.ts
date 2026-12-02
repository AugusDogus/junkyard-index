import { Effect } from "effect";
import { isHollanderBasicYard } from "../src/hollanderstores/placement.ts";
import { hollanderBodyLimit } from "../src/hollanderstores/roster.ts";
import { parseHollanderCard } from "./card.ts";
import { readRoster, rosterClaim, sha256 } from "./roster-body.ts";

export function makeHollanderHandler() {
  let parsing = false;

  return async (request: Request) => {
    const url = new URL(request.url);

    if (url.href.includes("?") || url.hash) return new Response(null, { status: 404 });

    if (url.pathname === "/ready")
      return request.method === "GET"
        ? Response.json({ ready: true })
        : new Response(null, { status: 405, headers: { allow: "GET" } });
    const code = /^\/v1\/([a-z0-9]+)\/card$/.exec(url.pathname)?.[1];

    if (!isHollanderBasicYard(code)) return new Response(null, { status: 404 });

    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    const maxBytes = hollanderBodyLimit(code);
    const claim = rosterClaim(request.headers, maxBytes);

    if (claim instanceof Response) return claim;

    if (parsing) return new Response(null, { status: 503 });
    parsing = true;

    try {
      const html = await readRoster(request, claim);
      const card = await Effect.runPromise(parseHollanderCard(code, html));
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
    maxRequestBodySize: hollanderBodyLimit("strickerauto"),
    fetch: makeHollanderHandler(),
    error() {
      return new Response(null, { status: 400 });
    },
  });
