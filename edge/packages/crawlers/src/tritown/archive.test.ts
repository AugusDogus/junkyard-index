import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { ordinarySha256 } from "../ordinary-document.ts";
import { tritownArchiveFixture } from "./archive.test-support.ts";

test("replays immutable raw documents and independently checks every winning donor", async () => {
  const input = tritownArchiveFixture();
  const { result } = await Effect.runPromise(input.replay());
  expect(result.vehicles.length).toBe(159);
  expect(result.evidence.requests).toBe(33);
  const checkpoint = input.manifest.checkpoints[0];

  if (!checkpoint) throw new Error("Missing fixture checkpoint");
  checkpoint.snapshotSha256 = ordinarySha256("different membership");
  expect(Result.isFailure(await Effect.runPromise(Effect.result(input.replay())))).toBe(true);
});

test("rejects reordered and changed response bytes under a valid release hash", async () => {
  const input = tritownArchiveFixture();
  input.manifest.documents.reverse();
  expect(Result.isFailure(await Effect.runPromise(Effect.result(input.replay())))).toBe(true);
  input.manifest.documents.reverse();

  for (const key of input.objects.keys()) {
    input.objects.set(key, new TextEncoder().encode("changed"));
    break;
  }

  expect(Result.isFailure(await Effect.runPromise(Effect.result(input.replay())))).toBe(true);
});
