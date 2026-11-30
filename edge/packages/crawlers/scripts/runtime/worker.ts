import {
  runChesterfieldWorkload,
  startChesterfieldWorkload,
  stepChesterfieldWorkload,
} from "./chesterfield.ts";

interface Bindings {
  ORIGIN: { fetch(request: Request): Promise<Response> };
}

export default {
  async fetch(request: Request, env: Bindings) {
    const path = new URL(request.url).pathname;

    if (path === "/ready") return new Response("ready");
    const read = (r: Request) => env.ORIGIN.fetch(r);

    if (path === "/chesterfield/complete")
      return Response.json(await runChesterfieldWorkload(read));
    const runId = request.headers.get("x-run-id");

    if (!runId) return new Response("Missing run ID.", { status: 400 });

    if (path === "/chesterfield/start")
      return Response.json(await startChesterfieldWorkload(read, runId));

    if (path === "/chesterfield/step")
      return Response.json(await stepChesterfieldWorkload(read, await request.text(), runId));

    return new Response(null, { status: 404 });
  },
};
