import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { historicalBasicYards, parseHistoricalBasic } from "./hollanderstores-stricker-container-client.mjs";
import { rosterBytes } from "./hollanderstores-golden-archive.mjs";

export async function observeHollanderSource({
  run,
  root,
  entries,
  stageYard,
  pinnedBatches,
  strickerContainer,
  year,
}) {
  const runId = randomUUID();
  const rosters = new Map();
  const makeSteps = new Map();
  const seenBatches = new Set();
  const seed = JSON.parse(
    await readFile(join(root, "../hollanderstores-vpic-seed.json"), "utf8"),
  );
  let pending;
  let opening = 0;
  let closing = 0;
  let reusedOpenings = 0;
  let restoredLookups = 0;
  const containerParses = new Map();
  async function consumeArchivedPost(yard, url, form, mime) {
    assert.ok(
      pending &&
        pending.code === yard &&
        pending.entry.url === url &&
        String(form) === "hdnChangeDisplay=card" &&
        mime === "text/html",
      "Unexpected transport request outside the archived roster.",
    );
    const { entry, phase } = pending;
    pending = undefined;
    const receipt = entry[phase];
    const body = await rosterBytes(root, yard, receipt);
    if (phase === "opening") opening++;
    else closing++;
    return { body, receipt };
  }

  const result = await run({
    runId,
    startedAt: Date.now(),
    nowYear: year,
    previousAcceptedCount: null,
    previousLiveCount: async () => 0,
    stageYard,
    makeStore: {
      read: async (vins) => vins.map((vin) => seed[vin] ?? null),
      write: async () => {
        throw Error(
          "Offline source unexpectedly wrote to the captured catalog.",
        );
      },
    },
    captureMakes: async (key, load) => {
      const saved = makeSteps.get(key);
      if (saved) return saved;
      const [id, kind, purpose, hash] = key.split("/");
      assert.ok(
        id === runId &&
          kind === "makes" &&
          ["missing", "native"].includes(purpose),
      );
      let step;
      if (purpose === "missing") {
        const original = pinnedBatches[hash];
        assert.ok(
          original && !seenBatches.has(hash),
          "Missing distinct pinned logical lookup.",
        );
        seenBatches.add(hash);
        // An ordinary logical batch can contain cached positives and a frozen decoder miss.
        // Reuse its original result when the seed cannot satisfy the full ordered membership.
        if (original.fromSeed) step = await load();
        else {
          restoredLookups++;
          step = { key, values: original.values };
        }
        assert.ok(
          step.key === key &&
            JSON.stringify(step.values) === JSON.stringify(original.values),
          "Candidate make lookup differs from the pinned ordered batch.",
        );
      } else step = await load();
      makeSteps.set(key, step);
      return step;
    },
    capture: async (key, load) => {
      const [id, phase, code] = key.split("/");
      assert.ok(
        id === runId &&
          ["opening", "closing"].includes(phase) &&
          entries.has(code),
      );
      const saved = rosters.get(key);
      if (saved) {
        assert.equal(phase, "opening");
        reusedOpenings++;
        return saved;
      }
      assert.ok(!pending, "Concurrent Hollander source archive read.");
      pending = { entry: entries.get(code), phase, code };
      try {
        const receipt = await load();
        assert.ok(
          !pending && receipt.key === key,
          "Source did not consume its named HTTP response.",
        );
        rosters.set(key, receipt);
        return receipt;
      } finally {
        pending = undefined;
      }
    },
    readBasicRoster: strickerContainer === undefined ? undefined : async (phase, post, signal) => {
      signal.throwIfAborted();
      assert.ok(
        pending?.phase === phase &&
          historicalBasicYards.includes(post.yard) &&
          post.maxBytes === (post.yard === "strickerauto" ? 50 : 40) * 1024 * 1024,
        "Unexpected Basic archive placement.",
      );
      const { body, receipt } = await consumeArchivedPost(post.yard, post.url, post.body, post.mime);
      const normalized = parseHistoricalBasic(strickerContainer, post.yard, body, receipt);
      const key = post.yard + "/" + phase;
      assert.ok(!containerParses.has(key) && normalized.page.yard === post.yard);
      containerParses.set(key, {
        rawBytes: receipt.bytes,
        rawSha256: receipt.sha256,
        rows: normalized.page.total,
        normalizedBytes: normalized.bytes,
        normalizedSha256: normalized.sha256,
      });
      signal.throwIfAborted();
      return normalized.page;
    },
    transport: async ({ yard, url, init }) => {
      assert.ok(init.method === "POST" && init.redirect === "manual");
      assert.ok(strickerContainer === undefined || !historicalBasicYards.includes(yard), "A Basic yard skipped the private parser.");
      const { body } = await consumeArchivedPost(yard, url, init.body, init.headers.accept);
      return new Response(body, {
        headers: {
          "content-type": "text/html",
          "content-length": String(body.length),
        },
      });
    },
  });
  assert.ok(
    opening === entries.size &&
      closing === entries.size &&
      reusedOpenings === entries.size,
  );
  assert.equal(seenBatches.size, Object.keys(pinnedBatches).length);
  if (strickerContainer !== undefined) {
    const expected = historicalBasicYards.flatMap((yard) => [yard + "/opening", yard + "/closing"]);
    assert.deepEqual([...containerParses.keys()].sort(), expected.sort());
  }
  return {
    result,
    observer: {
      opening,
      closing,
      reusedOpenings,
      ...(strickerContainer !== undefined && { basicContainerParses: Object.fromEntries(containerParses) }),
      missingBatches: seenBatches.size,
      restoredLookups,
    },
  };
}
