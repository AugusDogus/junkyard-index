import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { replayAlsautoArchive } from "./archive.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const input = { previousAcceptedCount: 693, startedAt: Date.UTC(2026, 11, 4) };

const state = {
  source: "alsauto",
  version: 1,
  scope: "c2e1d40d52fd028e7a513fbd223b329f09e054bfa39699137a5ae2609b809245",
  phase: "complete",
  previousAcceptedCount: 693,
  evidence: [],
};

function encode(cursor: typeof state) {
  return JSON.stringify({ ...cursor, checksum: sha(JSON.stringify(cursor)) });
}

test("requires the addressed bytes, checkpoint checksum, predecessor and closing owner", async () => {
  const raw = encode(state);
  const expected = { ...input, archiveDigest: sha(raw) };
  await expect(Effect.runPromise(replayAlsautoArchive(expected, raw + " "))).rejects.toThrow(
    "immutable address",
  );
  const damaged = raw.replace('"previousAcceptedCount":693', '"previousAcceptedCount":692');
  await expect(
    Effect.runPromise(
      replayAlsautoArchive(
        { ...expected, archiveDigest: sha(damaged), previousAcceptedCount: 692 },
        damaged,
      ),
    ),
  ).rejects.toThrow("checksum");
  await expect(
    Effect.runPromise(replayAlsautoArchive({ ...expected, previousAcceptedCount: null }, raw)),
  ).rejects.toThrow("predecessor");
  await expect(Effect.runPromise(replayAlsautoArchive(expected, raw))).rejects.toThrow(
    "ended before",
  );
});
