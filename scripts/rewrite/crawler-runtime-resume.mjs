import assert from "node:assert/strict";
import { Buffer } from "node:buffer";

// The driver retains only the last acknowledged checkpoint across Worker restarts.
// The loopback origin owns staged objects independently of the Worker process.
export async function resumeCensus(provider, runWorker) {
  let state = null;
  let advances = 0;
  let invocations = 0;
  let maxCheckpointBytes = 0;
  let maxInvocationCpuMs = 0;
  let maxInvocationWallMs = 0;
  let maxNativeReads = 0;
  let maxReceiptReads = 0;
  let fixtureReads = 0;
  let repeatedReads = 0;
  let retries = 0;
  let terminal = null;
  const phases = [];

  for (const until of [8, Infinity]) {
    const measured = await runWorker(async (post, cpu) => {
      const invoke = async () => {
        const before = await cpu();
        const start = performance.now();
        const result = await post(provider + (state === null ? "/start" : "/step"), state);
        maxInvocationCpuMs = Math.max(maxInvocationCpuMs, (await cpu()) - before);
        maxInvocationWallMs = Math.max(maxInvocationWallMs, Math.round(performance.now() - start));
        const nativeReads = result.chargedSourceCalls ?? result.nativeReads ?? result.readCallbacks;
        assert(Number.isSafeInteger(nativeReads) && nativeReads >= 0);
        maxNativeReads = Math.max(maxNativeReads, nativeReads);
        maxReceiptReads = Math.max(maxReceiptReads, result.receiptReads ?? 0);
        fixtureReads += nativeReads;
        invocations++;
        return result;
      };
      while (!terminal && advances < until) {
        assert(advances < 2_000, "Checkpoint cursor did not reach publication.");
        const result = await invoke();
        if (advances === 0 || advances === 8) {
          const retry = await invoke();
          assert.equal(retry.state, result.state, "Replaying the acknowledged checkpoint changed its successor.");
          assert.equal(retry.publicationDigest, result.publicationDigest);
          assert.equal(retry.digest, result.digest);
          repeatedReads += retry.chargedSourceCalls ?? retry.nativeReads ?? retry.readCallbacks;
          retries++;
        }
        state = result.state;
        advances++;
        if (state === null) terminal = result;
        else {
          assert.equal(typeof state, "string");
          maxCheckpointBytes = Math.max(maxCheckpointBytes, Buffer.byteLength(state));
        }
      }
    });
    phases.push(measured);
  }
  assert(terminal && retries === 2 && phases.length === 2);
  assert.equal(repeatedReads, 0, "Acknowledged receipts must prevent repeat source reads.");
  assert(maxNativeReads <= (provider === "chesterfield" ? 32 : 8), "Fixture dispatch bound exceeded.");
  return { terminal, advances, invocations, restartedWorkers: 1, retries, repeatedReads, fixtureReads,
    maxNativeReads, maxReceiptReads, maxCheckpointBytes, maxInvocationCpuMs, maxInvocationWallMs, phases };
}
