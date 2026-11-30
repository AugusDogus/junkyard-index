import { originMeter } from "./origin-meter.ts";
import { urgiisStorageOrigin } from "./urgiis-storage.ts";
import { chesterfieldOrigin, chesterfieldNativeOrigin } from "./chesterfield-fixture.ts";
import { urgiisRuntimeDocument } from "./urgiis-fixture.ts";

const meter = originMeter();

async function dispatch(request: Request) {
  const path = new URL(request.url).pathname;

  if (path.startsWith("/urgiis-storage/")) return urgiisStorageOrigin(request);

  if (path.startsWith("/chesterfield/")) {
    if (path.startsWith("/chesterfield/state/") || request.headers.has("x-stage-run"))
      return chesterfieldOrigin(request, (input) => meter.record(input, chesterfieldNativeOrigin));

    return chesterfieldNativeOrigin(request);
  }

  const [, yard, scenario, rawOrdinal] = path.split("/");
  const ordinal = Number(rawOrdinal);

  if (
    (yard !== "lambert" && yard !== "norbs") ||
    (scenario !== "complete" && scenario !== "closing-drift" && scenario !== "oversized") ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0
  )
    return new Response(null, { status: 400 });
  const row = urgiisRuntimeDocument(yard, scenario, ordinal);

  if (!row) return new Response(null, { status: 404 });

  return new Response(row.html, {
    headers: { "x-native-url": row.url, "content-type": "text/html; charset=utf-8" },
  });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.CRAWLER_FIXTURE_PORT),
  fetch(request) {
    const path = new URL(request.url).pathname;

    if (path === "/ready") return new Response("ready");

    if (path === "/measurements") return meter.summary();

    return meter.record(request, dispatch);
  },
});

console.log("Synthetic crawl origin listening at " + server.url);
