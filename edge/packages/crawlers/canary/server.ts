import { strickerProfile, verifyStricker } from "./census.ts";
import { hollanderProfileRoster } from "../scripts/hollander-profile-fixture.ts";

function verify() {
  return verifyStricker(
    strickerProfile.rows,
    (phase) =>
      new Blob([
        hollanderProfileRoster(
          strickerProfile.yard,
          strickerProfile.rows,
          strickerProfile.bytes,
          phase,
        ),
      ]),
  );
}

let run: ReturnType<typeof verify> | undefined;

Bun.serve({
  hostname: "0.0.0.0",
  port: 8080,
  idleTimeout: 120,
  maxRequestBodySize: 1,
  async fetch(request) {
    const url = new URL(request.url);
    const health = url.pathname === "/" || url.pathname === "/ready";

    if (url.search || (!health && url.pathname !== "/verify"))
      return new Response(null, { status: 404 });
    const method = health ? "GET" : "POST";

    if (request.method !== method)
      return new Response(null, { status: 405, headers: { allow: method } });

    if ((await request.arrayBuffer()).byteLength !== 0) return new Response(null, { status: 400 });

    if (health) return Response.json({ ready: true });

    try {
      run ??= verify().catch((cause) => {
        run = undefined;
        throw cause;
      });
      const receipt = await run;

      return Response.json({ status: "passed", yard: strickerProfile.yard.code, ...receipt });
    } catch {
      return Response.json(
        { error: "Synthetic Stricker census failed admission or membership verification." },
        { status: 500 },
      );
    }
  },
  error() {
    return Response.json({ error: "The canary could not read the request." }, { status: 400 });
  },
});
