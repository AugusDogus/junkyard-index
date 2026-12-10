import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { observeCrawlHttp } from "./crawl-http-observer";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";

test("counts each Row52 socket send under its exact opted-in GET target", () => {
  const previous = process.env.ROW52_DISPATCH_TARGETS;
  const origin = "https://api.row52.com";
  const path = "/odata/Vehicles?%24skip=0";
  const digest = createHash("sha256")
    .update(origin + path)
    .digest("hex");
  const request = { method: "GET", origin, path };
  const traffic = new CrawlTraffic();
  const created = channel("undici:request:create");
  const sent = channel("undici:client:sendHeaders");
  observeCrawlHttp();
  try {
    crawlTraffic.run(traffic, () => {
      delete process.env.ROW52_DISPATCH_TARGETS;
      created.publish({ request });
      sent.publish({ request });
      process.env.ROW52_DISPATCH_TARGETS = "true";
      sent.publish({ request });
      sent.publish({ request });
      for (const other of [
        { ...request, method: "POST" },
        { ...request, path: "/account/private" },
        { ...request, origin: "https://other.example.org" },
      ]) {
        created.publish({ request: other });
        sent.publish({ request: other });
      }
    });
    expect(
      traffic
        .rows()
        .map((row) => [
          "row52TargetSha256" in row ? row.row52TargetSha256 : null,
          row.count,
        ]),
    ).toEqual([
      [null, 3],
      [digest, 2],
      [null, 1],
    ]);
    expect(JSON.stringify(traffic.rows())).not.toContain(path);
  } finally {
    if (previous === undefined) delete process.env.ROW52_DISPATCH_TARGETS;
    else process.env.ROW52_DISPATCH_TARGETS = previous;
  }
});
