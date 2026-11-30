import {
  runChesterfieldWorkload,
  startChesterfieldWorkload,
  stepChesterfieldWorkload,
} from "./chesterfield.ts";
import { runUrgiisRuntime, startUrgiisWorkload, stepUrgiisWorkload } from "./urgiis.ts";

interface Bindings {
  ORIGIN: { fetch(request: Request): Promise<Response> };
}

export default {
  async fetch(request: Request, env: Bindings) {
    const path = new URL(request.url).pathname;

    if (path === "/ready") return new Response("ready");
    const runId = request.headers.get("x-run-id");

    if (path.endsWith("/start") && !runId) return new Response("Missing run ID.", { status: 400 });
    const read = (r: Request) => env.ORIGIN.fetch(r);

    if (path === "/chesterfield/start")
      return Response.json(await startChesterfieldWorkload(read, runId ?? ""));

    if (path === "/chesterfield/step")
      return Response.json(await stepChesterfieldWorkload(read, await request.text(), runId ?? ""));

    if (path === "/chesterfield/complete")
      return Response.json(await runChesterfieldWorkload(read));
    const [, yard, scenario] = path.split("/");

    if (yard === "lambert" || yard === "norbs") {
      if (scenario === "start")
        return Response.json(await startUrgiisWorkload(yard, read, runId ?? ""));

      if (scenario === "step")
        return Response.json(
          await stepUrgiisWorkload(yard, read, await request.text(), runId ?? ""),
        );
    }

    if (
      (yard !== "lambert" && yard !== "norbs") ||
      (scenario !== "complete" && scenario !== "closing-drift" && scenario !== "oversized")
    )
      return new Response(null, { status: 404 });

    const result = await runUrgiisRuntime(yard, scenario, async (ordinal) => {
      const response = await read(
        new Request("http://fixture.invalid/" + yard + "/" + scenario + "/" + ordinal),
      );

      if (response.status === 404) return undefined;
      const url = response.headers.get("x-native-url");

      if (!response.ok || !url)
        throw new Error("Synthetic origin failed to supply a qualified document.");

      return { url, html: await response.text() };
    });

    return Response.json(result);
  },
};
