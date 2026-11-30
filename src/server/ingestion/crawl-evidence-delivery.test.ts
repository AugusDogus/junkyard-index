import { expect, test } from "bun:test";
import { deliverCrawlEvidence } from "./crawl-evidence-delivery";
import { CrawlTraffic } from "./crawl-traffic";

test("delivery retries the identical report after a lost acknowledgement", async () => {
  const traffic = new CrawlTraffic();
  traffic.dispatch(
    "yard.example",
    "http",
    0,
  )({ kind: "response", status: 200, challenge: false });
  const bodies: BodyInit[] = [];
  const post = async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.body) throw new Error("Missing body");
    expect(init.redirect).toBe("error");
    bodies.push(init.body);
    if (bodies.length === 1) throw new Error("acknowledgement lost");
    return new Response(null, { status: 204 });
  };
  await deliverCrawlEvidence(
    { url: "https://collector.example/v1/crawl-reports", key: "fixture" },
    "yard",
    traffic.rows(),
    post,
  );
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(bodies[1]);
});
