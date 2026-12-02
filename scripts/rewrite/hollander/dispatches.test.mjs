import { expect, test } from "bun:test";
import { dispatches } from "./dispatches.mjs";
import { sha } from "./winning-links.mjs";

const day = "2026-12-01";
const make = (stack, rows, closed = true) => {
  const from = day + "T00:00:00Z",
    until = closed ? "2026-12-02T00:13:20Z" : day + "T07:20:00Z";
  const reports = rows.length
    ? [
        {
          uploadedAt: day + "T07:15:00Z",
          report: { stack, id: crypto.randomUUID(), source: "hollanderstores", rows },
        },
      ]
    : [];
  const bytes = Buffer.from(JSON.stringify({ from, until, stack, reports }));
  return {
    bytes,
    manifest: {
      version: 1,
      bucket: "junkyard-index-rewrite-crawlreports-parallel-test",
      readPermission: "object-read-only",
      manifestSha256: "a".repeat(64),
      firstListPages: 1,
      secondListPages: 1,
      from,
      until,
      capturedAt: until,
      objects: reports.length,
      matchedManifests: 2,
      rawSha256: sha(bytes),
      prefix: "v1/" + stack + "/",
    },
  };
};
const row = {
  utcDay: 20788,
  host: "leblancsauto.hollanderstores.com",
  yard: "leblancsauto",
  transport: "http",
  outcome: { kind: "response", status: 200, challenge: false },
  count: 2,
};

test("reports missing senders and partial days as unknown even after two witnessed POSTs", () => {
  const vercel = make("vercel", [row]);
  expect(dispatches(day, [vercel]).yards[0]).toMatchObject({
    vercelObservedPair: true,
    cloudflare: null,
    observedPair: null,
  });
  expect(dispatches(day, [vercel, make("cloudflare", [], false)]).yards[0].observedPair).toBeNull();
  expect(dispatches(day, [vercel, make("cloudflare", [])]).yards[0].observedPair).toBe(true);
  expect(
    dispatches(day, [vercel, make("cloudflare", [{ ...row, host: "other.example" }])]).yards[0]
      .observedPair,
  ).toBe(false);
  expect(
    dispatches(day, [vercel, make("cloudflare", [{ ...row, yard: "wrong" }])]).yards[0]
      .observedPair,
  ).toBe(false);
});
