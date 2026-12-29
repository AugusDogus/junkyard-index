import { expect, test } from "bun:test";
import { CrawlTraffic } from "./crawl-traffic";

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
