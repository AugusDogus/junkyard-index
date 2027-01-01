import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  isUrgiisReceiptOnly,
  urgiisReceiptOnly,
  urgiisWinningRefs,
} from "./urgiis-receipt";

test("Vercel ordinary URG transport captures a physical socket only once", () => {
  const outcome = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      "--test",
      "src/server/ingestion/urgiis-ordinary.node.ts",
    ],
    { encoding: "utf8", timeout: 45_000 },
  );
  expect(
    outcome.status,
    `signal: ${outcome.signal}, error: ${outcome.error?.message}\n${outcome.stdout}${outcome.stderr}`,
  ).toBe(0);
}, 60_000);
test("winning receipt-only and inventory chunks preserve order across checkpoint state replacement", () => {
  const a = { sha256: "a".repeat(64), size: 10 },
    b = { sha256: "b".repeat(64), size: 20 };
  const first = urgiisReceiptOnly("run", a);
  const next =
    "ingestion-runs/run/urgiis/native-" + b.sha256 + "-20/chunk-random.json.gz";
  expect(isUrgiisReceiptOnly(first)).toBe(true);
  expect(isUrgiisReceiptOnly(next)).toBe(false);
  expect(
    urgiisWinningRefs([
      first,
      "ingestion-runs/run/urgiis/checkpoint-state/state.gz",
      next,
    ]),
  ).toEqual([a, b]);
});
