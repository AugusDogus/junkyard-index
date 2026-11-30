import { chesterfieldNativeOrigin, chesterfieldOrigin } from "./chesterfield-fixture.ts";
import { originMeter } from "./origin-meter.ts";

const meter = originMeter();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.CRAWLER_FIXTURE_PORT),
  fetch(request) {
    const path = new URL(request.url).pathname;

    if (path === "/ready") return new Response("ready");

    if (path === "/measurements") return meter.summary();

    if (path.startsWith("/chesterfield/state/") || request.headers.has("x-stage-run"))
      return meter.record(request, (r) =>
        chesterfieldOrigin(r, (input) => meter.record(input, chesterfieldNativeOrigin)),
      );

    return meter.record(request, chesterfieldNativeOrigin);
  },
});

console.log("Synthetic crawl origin listening at " + server.url);
