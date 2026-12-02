import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, retainDay } from "./row52-checkpoint-custody.mjs";

const sealer = fileURLToPath(
  new URL(
    "../../edge/apps/hosted/cloud/scripts/seal-row52-day.py",
    import.meta.url,
  ),
);
const day = "2026-12-01",
  run = "10000000-0000-4000-8000-000000000001";
const attempt = "20000000-0000-4000-8000-000000000002",
  start = Date.parse(day + "T07:00:00Z");
const initial = { afterLocationId: 0, locationIds: [], skip: 0 };
const after = { ...initial, afterLocationId: 42 };
function fixture() {
  const body = Buffer.from('{"value":[]}'),
    url = "https://api.row52.com/odata/Locations";
  const doc = {
    stack: "vercel",
    mode: "observed",
    kind: "directory",
    attemptId: attempt,
    logicalKeySha256: digest("directory"),
    url,
    localYards: [],
    receivedAt: start,
    bytes: body.length,
    sha256: digest(body),
  };
  const chunk = {
    version: 1,
    source: "row52",
    day,
    runId: run,
    ordinal: 0,
    previous: null,
    before: initial,
    after,
    status: "complete",
    documents: [doc],
  };
  const row = {
    id: run + ":row52",
    run_id: run,
    source: "row52",
    status: "success",
    acceptance_status: "accepted",
    started_at: start,
    commit_started_at: start + 1,
    inventory_published_at: start + 2,
    pages_processed: 1,
    vehicles_processed: 0,
    unique_vehicles: 0,
    duplicate_vehicles: 0,
    rejected_vehicles: 0,
  };
  const identity = {
    stack: "vercel",
    source: "row52",
    day,
    runId: run,
    attemptId: attempt,
    method: "GET",
    logicalKeySha256: doc.logicalKeySha256,
    requestBodySha256: digest(""),
    targetSha256: digest(url),
    localYards: [],
  };
  const witness = {
    sentAt: start,
    receivedAt: start,
    finishedAt: start,
    outcome: {
      kind: "document",
      status: 200,
      contentType: "application/json",
      sha256: digest(body),
      size: body.length,
    },
  };
  return { body, row, chunk, identity, witness };
}
async function withCase(f) {
  const root = await mkdtemp(join(tmpdir(), "row52-test-"));
  try {
    await f(root, fixture());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
function inputs(v) {
  const raw = Buffer.from(JSON.stringify(v.chunk)),
    pin = digest(raw);
  const cursor = v.cursor ?? {
    ...after,
    nativeReceipt: { ordinal: 0, sha256: pin },
  };
  v.row.next_cursor = JSON.stringify(cursor);
  return [
    day,
    JSON.stringify({ runs: [v.row] }),
    JSON.stringify({
      observations: [{ identity: v.identity, witness: v.witness }],
    }),
    async (d, r) => {
      assert.equal(d, day);
      assert.equal(r, run);
      return {
        checkpoint: async (path) => {
          assert.equal(
            path,
            "row52-native/v1/" + day + "/" + run + "/" + pin + ".json",
          );
          if (v.missing) throw new Error("Blob object missing");
          return v.badBlob ? Buffer.from("different") : raw;
        },
        body: async (key) => {
          assert.equal(
            key,
            "archive/observed/row52/" +
              day +
              "/" +
              run +
              "/" +
              attempt +
              "/body",
          );
          return v.badBody ? Buffer.alloc(v.body.length) : v.body;
        },
      };
    },
  ];
}

test("retains the original chain and makes both production and tagged cursors repeatable", async () =>
  withCase(async (root, v) => {
    for (const tagged of [false, true]) {
      const head = { ordinal: 0, sha256: digest(JSON.stringify(v.chunk)) };
      v.cursor = {
        ...(tagged ? { source: "row52" } : {}),
        ...after,
        nativeReceipt: head,
      };
      const dest = join(root, String(tagged));
      const [d, ordinary, ledger, readers] = inputs(v);
      await retainDay(d, ordinary, ledger, dest, readers);
      const [receipt] = await retainDay(d, ordinary, ledger, dest, readers);
      assert.deepEqual(receipt.chunks, [head.sha256]);
      const saved = join(dest, run);
      assert.equal(
        JSON.parse(await readFile(join(saved, "source-run.json"))).next_cursor,
        v.row.next_cursor,
      );
      await writeFile(
        join(saved, "ordinary-publication.json"),
        JSON.stringify({
          runId: run,
          startedAt: start,
          publishedAt: start + 2,
          yards: [],
          prior: {},
        }),
      );
      await writeFile(join(saved, "traffic.json"), "{}");
      const seal = () =>
        execFileSync("python3", [sealer, saved], { encoding: "utf8" });
      assert.equal(seal(), seal());
      const authority = JSON.parse(
        await readFile(join(saved, "authority.json")),
      );
      assert.equal(authority.sourceRun.nextCursor.source, "row52");
      assert.equal(
        JSON.parse(await readFile(join(saved, "source-run.json"))).next_cursor,
        v.row.next_cursor,
      );
    }
  }));

const cases = {
  "missing native head": (v) => {
    v.cursor = after;
  },
  "conflicting cursor source": (v) => {
    v.cursor = { source: "other" };
  },
  "foreign row identity": (v) => {
    v.row.id = attempt + ":row52";
  },
  "foreign row source": (v) => {
    v.row.source = "other";
  },
  "foreign checkpoint run": (v) => {
    v.chunk.runId = attempt;
  },
  "broken parent chain": (v) => {
    v.chunk.previous = digest("another");
  },
  "paused terminal chunk": (v) => {
    v.chunk.status = "paused";
  },
  "reused physical attempt": (v) => {
    v.chunk.documents.push(v.chunk.documents[0]);
  },
  "missing private Blob": (v) => {
    v.missing = true;
  },
  "modified private Blob": (v) => {
    v.badBlob = true;
  },
  "different ledger target": (v) => {
    v.identity.targetSha256 = digest("other");
  },
  "foreign ledger run": (v) => {
    v.identity.runId = attempt;
  },
  "modified R2 bytes": (v) => {
    v.badBody = true;
  },
};
for (const [name, change] of Object.entries(cases))
  test(name, async () =>
    withCase(async (root, v) => {
      change(v);
      const [d, ordinary, ledger, readers] = inputs(v);
      await assert.rejects(() => retainDay(d, ordinary, ledger, root, readers));
      assert.deepEqual(await readdir(root), []);
    }),
  );

test("keeps conflicting earlier evidence", async () =>
  withCase(async (root, v) => {
    const dir = join(root, run);
    await mkdir(dir);
    await writeFile(join(dir, "custody.json"), "original");
    const [d, ordinary, ledger, readers] = inputs(v);
    await assert.rejects(() => retainDay(d, ordinary, ledger, root, readers));
    assert.equal(await readFile(join(dir, "custody.json"), "utf8"), "original");
  }));
