import { expect, test } from "bun:test";
import { winningTerminal } from "./checkpoint.ts";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";

const winner = {
  source: "hollanderstores",
  day: "2026-12-01",
  runId: crypto.randomUUID(),
  nativeReceipt: "a".repeat(64),
  manifestSha256: "1".repeat(64),
} as const;

test("requires the winning, persisted complete native cursor and exact run-owned checkpoint path", () => {
  const cursor = {
    source: winner.source,
    version: 2,
    scope: "3548ddf2",
    phase: "complete",
    nativeReceipt: winner.nativeReceipt,
    requests: 547,
    checksum: "08775259",
    statePath: `ingestion-runs/${winner.runId}/hollanderstores/checkpoint-state/state.json-y73y3Uq8SuJmIySZA9g98lQNpP3LcK.gz`,
    preserved: ["strickerauto"],
  };

  const encode = (value: typeof cursor) => new TextEncoder().encode(JSON.stringify(value));

  const decode = (candidate: typeof cursor) => {
    const bytes = encode(candidate);

    return winningTerminal(bytes, { ...winner, checkpointSha256: digestBytes(bytes) });
  };

  expect(decode(cursor)).toEqual({ requests: 547, preserved: ["strickerauto"] });

  for (const altered of [
    { ...cursor, nativeReceipt: "b".repeat(64) },
    { ...cursor, phase: "ready" },
    { ...cursor, scope: "ffffffff" },
    { ...cursor, statePath: "" },
    { ...cursor, statePath: cursor.statePath.replace(winner.runId, crypto.randomUUID()) },
    { ...cursor, preserved: ["strickerauto", "strickerauto"] },
    { ...cursor, preserved: ["unregistered"] },
  ])
    expect(() => decode(altered)).toThrow();
  expect(() =>
    winningTerminal(encode(cursor), { ...winner, checkpointSha256: "0".repeat(64) }),
  ).toThrow("promoted");
});
