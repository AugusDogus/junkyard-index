import { expect, test } from "bun:test";
import { deliverCrawlEvidence } from "./crawl-evidence-delivery";
import { CrawlTraffic } from "./crawl-traffic";
import { z } from "zod/v4";
import type { BristolReceipt } from "./bristol-delivery-receipt";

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
  const delivered = await deliverCrawlEvidence(
    { url: "https://collector.example/v1/crawl-reports", key: "fixture" },
    "yard",
    traffic.rows(),
    post,
  );
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(bodies[1]);
  const body = z.object({ id: z.uuid() }).parse(JSON.parse(String(bodies[0])));
  expect(delivered).toEqual([body.id]);
});

test("keeps all physical sends when the per-chunk timing allowance is full", () => {
  const traffic = new CrawlTraffic();
  for (let i = 0; i < 260; i++) {
    const attempt = traffic.timedDispatch(
      "alshnedauto.com",
      "bristol",
      1000 + i,
    );
    attempt.settle({ kind: "response", status: 200, challenge: false });
    attempt.finish?.(1020 + i);
  }
  const rows = traffic.rows();
  expect(rows.filter((row) => "timing" in row)).toHaveLength(256);
  expect(rows.filter((row) => !("timing" in row)).map((r) => r.count)).toEqual([
    4,
  ]);
});

test("records all planned reports before sending and each terminal after final acknowledgement", async () => {
  const traffic = new CrawlTraffic();
  for (let i = 0; i < 257; i++) {
    traffic.dispatch(
      "host" + i,
      "http",
      0,
    )(i === 0 ? { kind: "cached" } : { kind: "unanswered" });
  }
  const evidence: BristolReceipt[] = [];
  const changes: string[] = [];
  const ids: string[] = [];
  const statuses = [503, 201, 403];
  const delivered = await deliverCrawlEvidence(
    { url: "https://collector.example", key: "fixture" },
    "alshned",
    traffic.rows(),
    async (_, init) => {
      if (typeof init.body !== "string") throw Error("Expected a report");
      const body = z.object({ id: z.uuid() }).parse(JSON.parse(init.body));
      ids.push(body.id);
      changes.push("send");
      return new Response(null, { status: statuses.shift() });
    },
    async (value) => {
      evidence.push(value);
      changes.push(value.kind);
    },
  );
  expect(delivered).toBeNull();
  expect(changes).toEqual([
    "plan",
    "send",
    "send",
    "terminal",
    "send",
    "terminal",
  ]);
  expect(ids[0]).toBe(ids[1]);
  const [first, , second] = ids;
  if (!first || !second)
    throw Error("Missing the two fixture report identities");
  expect(evidence).toEqual([
    {
      kind: "plan",
      batches: [
        { id: first, rows: 256, dispatches: 255 },
        { id: second, rows: 1, dispatches: 1 },
      ],
    },
    { kind: "terminal", id: first, attempts: [503, 201] },
    { kind: "terminal", id: second, attempts: [403] },
  ]);
});

test("emits a zero-report plan when the source makes no requests", async () => {
  const receipts: unknown[] = [];
  const delivered = await deliverCrawlEvidence(
    { url: "https://collector.example", key: "fixture" },
    "alshned",
    [],
    async () => {
      throw Error("Unexpected post");
    },
    async (value) => {
      receipts.push(value);
    },
  );
  expect(delivered).toEqual([]);
  expect(receipts).toEqual([{ kind: "plan", batches: [] }]);
});
