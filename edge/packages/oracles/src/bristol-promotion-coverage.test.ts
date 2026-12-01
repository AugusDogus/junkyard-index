import { expect, test } from "bun:test";
import { Effect } from "effect";
import { nativeBristolDeployments } from "./bristol-promotion-coverage.ts";

const promotion = {
  deploymentId: "dpl_" + "a".repeat(24),
  commit: "a".repeat(40),
  promotedAt: 50,
  promotionReceiptSha256: "b".repeat(64),
};

const changed = { ...promotion, deploymentId: "dpl_" + "b".repeat(24), promotedAt: 120 };

const capture = {
  day: "2026-12-02",
  project: "junkyard-index",
  through: 200,
  active: [promotion, changed],
};

const pins = (value: typeof capture) =>
  nativeBristolDeployments(JSON.stringify(value), 100, 200, 205);

test("requires uninterrupted verified production coverage before day start and through late delivery", async () => {
  expect([...(await Effect.runPromise(pins(capture)))]).toEqual([
    promotion.deploymentId,
    changed.deploymentId,
  ]);

  for (const value of [
    { ...capture, active: [] },
    { ...capture, active: [{ ...promotion, promotedAt: 101 }] },
    { ...capture, through: 199 },
    { ...capture, through: 206 },
    { ...capture, active: [promotion, promotion] },
    { ...capture, active: [changed, promotion] },
    { ...capture, active: [promotion, { ...changed, promotedAt: 99 }] },
    { ...capture, active: [promotion, { ...changed, promotedAt: 201 }] },
    { ...capture, project: "other" },
    { ...capture, day: "2026-12-01" },
    { ...capture, active: [{ ...promotion, promotionReceiptSha256: "missing" }] },
  ])
    expect(await Effect.runPromise(Effect.isFailure(pins(value)))).toBe(true);
});
