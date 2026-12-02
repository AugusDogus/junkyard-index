import { expect, test } from "bun:test";
import { Effect } from "effect";
import { verifyTraffic, type Row52Traffic } from "./traffic.ts";

const day = "2026-12-01";
const start = Date.parse(day + "T00:00:00Z");
const width = 86_400_000;
const host = "host:api.row52.com";

const scopes = [
  { scope: host, vercel: 2, cloudflare: 0 },
  { scope: "yard:shared", vercel: 1, cloudflare: 0 },
];

const window = (from: number) => ({
  from,
  until: from + width,
  closedAt: from + width,
  unattributed: 0,
  scopes,
});

const traffic: typeof Row52Traffic.Type = {
  version: 1,
  host,
  baseline: window(start - width),
  ordinary: window(start),
  routes: [
    { code: "2", physical: "yard:shared" },
    { code: "13", physical: "yard:shared" },
  ],
};

const check = (data: typeof traffic) =>
  Effect.runSync(
    Effect.result(
      verifyTraffic(
        day,
        data,
        [
          { receivedAt: start, localYards: [] },
          { receivedAt: start + 1, localYards: ["2", "13"] },
        ],
        ["2", "13"],
      ),
    ),
  )._tag;

test("a directory request charges the host and a grouped request charges each physical yard once", () => {
  expect(check(traffic)).toBe("Success");
});

test("every physical scope needs two complete windows with zero candidate sends", () => {
  expect(check({ ...traffic, ordinary: { ...traffic.ordinary, unattributed: 1 } })).toBe("Failure");
  expect(
    check({
      ...traffic,
      baseline: {
        ...traffic.baseline,
        scopes: [...scopes, { scope: "yard:absent", vercel: 1, cloudflare: 0 }],
      },
    }),
  ).toBe("Failure");
  expect(
    check({
      ...traffic,
      ordinary: { ...traffic.ordinary, scopes: scopes.map((s) => ({ ...s, cloudflare: 1 })) },
    }),
  ).toBe("Failure");
});
