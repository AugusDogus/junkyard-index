import { expect, test } from "bun:test";
import { collectReceipt } from "./collector";
import {
  AUDIT_END,
  PREFIX,
  WINDOW_END,
  WINDOW_START,
  WRITE_END,
} from "./receipt";
import { sha256, type ReceiptStorage } from "./storage";

const token = "a".repeat(64);
const headers = {
  authorization: "Bearer " + token,
  "content-type": "application/json",
  "if-none-match": "*",
};
const now = WINDOW_START - 60000;
const smoke = (probe: "first" | "conflict") =>
  JSON.stringify({
    version: 1,
    kind: "receipt-sink-smoke",
    windowStart: WINDOW_START,
    probe,
  });

function fixture() {
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  const states = new Map<string, string>();
  const storage: ReceiptStorage = {
    reserve: async (k, h) => {
      if (states.has(k)) return false;
      states.set(k, "pending:" + h);
      return true;
    },
    state: async (k) => states.get(k) ?? null,
    states: async (keys) => keys.map((k) => states.get(k) ?? null),
    commit: async (k, h) => {
      const state = states.get(k);
      if (state !== "stored:" + h && state !== "pending:" + h) return false;
      states.set(k, "stored:" + h);
      return true;
    },
    create: async (k, b) => {
      if (blobs.has(k)) throw Error("Immutable object already exists");
      blobs.set(k, b);
    },
    read: async (k) => blobs.get(k) ?? null,
  };
  const ask = (path: string, init: RequestInit, time = now) =>
    collectReceipt(
      new Request("https://fixture.invalid" + PREFIX + path, init),
      { verifier: sha256(token), now: () => time, storage: () => storage },
    );
  const put = (value: string) =>
    ask("smoke.json", { method: "PUT", headers, body: value });
  return { states, blobs, storage, ask, put };
}

test("reserves one digest across competing writes and rereads exact private bytes", async () => {
  const f = fixture();
  const result = await Promise.all([
    f.put(smoke("first")),
    f.put(smoke("conflict")),
  ]);
  expect(result.map((r) => r.status)).toContain(201);
  expect(f.blobs.size).toBe(1);
  const reply = await f.ask("smoke.json", { headers });
  expect(await reply.text()).toBe(smoke("first"));
  expect(reply.headers.get("cache-control")).toBe("private, no-store");
  expect((await f.put(smoke("conflict"))).status).toBe(412);
  expect((await f.put(smoke("first"))).status).toBe(412);
  f.blobs.set("smoke.json", Buffer.from("damaged"));
  expect((await f.ask("smoke.json", { headers })).status).toBe(503);
});

test("a retry can finish only the original content after an interrupted immutable write", async () => {
  const f = fixture();
  const original = f.storage.create;
  f.storage.create = async () => {
    throw Error("simulated write failure");
  };
  expect((await f.put(smoke("first"))).status).toBe(503);
  expect((await f.put(smoke("conflict"))).status).toBe(503);
  expect((await f.ask("smoke.json", { headers })).status).toBe(503);
  f.storage.create = async (k, b) => {
    await original(k, b);
    throw Error("simulated lost acknowledgement");
  };
  expect((await f.put(smoke("first"))).status).toBe(412);
  expect(await (await f.ask("smoke.json", { headers })).text()).toBe(
    smoke("first"),
  );
});

test("rejects unauthorized reads and writes, excess streams and invalid paths before storage", async () => {
  const f = fixture();
  for (const method of ["GET", "PUT"])
    expect((await f.ask("smoke.json", { method })).status).toBe(401);
  for (const path of [
    "other.json",
    "buyer/48.json",
    "buyer%2F00.json",
    "smoke.json?prefix=foo",
  ])
    expect((await f.ask(path, { headers })).status).toBe(404);
  expect(
    (await f.ask("buyer/00.json", { method: "PUT", headers, body: "{}" }))
      .status,
  ).toBe(409);
  expect(
    (
      await f.ask("smoke.json", {
        method: "PUT",
        headers: { ...headers, "if-none-match": '"foo"' },
        body: smoke("first"),
      })
    ).status,
  ).toBe(428);
  expect(
    (
      await f.ask("smoke.json", {
        method: "PUT",
        headers: { ...headers, "content-type": "text/plain" },
        body: smoke("first"),
      })
    ).status,
  ).toBe(415);
  expect((await f.put("x".repeat(257))).status).toBe(413);
  expect(
    (
      await f.ask("smoke.json", {
        method: "PUT",
        headers,
        body: new Uint8Array([0xff]),
      })
    ).status,
  ).toBe(400);
  expect((await f.ask("smoke.json", { headers }, AUDIT_END)).status).toBe(410);
  expect(f.states.size).toBe(0);
});

test("a final manifest requires all 48 ordered, verified digests", async () => {
  const f = fixture();
  const digests = Array.from({ length: 48 }, (_, i) => sha256(String(i)));
  const body = JSON.stringify({
    version: 1,
    kind: "ssr",
    windowStart: WINDOW_START,
    hours: 48,
    gateDays: 0,
    hourSha256: digests,
  });
  const save = () =>
    f.ask("ssr-final.json", { method: "PUT", headers, body }, WINDOW_END);
  expect((await save()).status).toBe(409);
  for (const [i, hash] of digests.entries())
    f.states.set(
      "ssr/" + String(i).padStart(2, "0") + ".json",
      "stored:" + hash,
    );
  expect((await save()).status).toBe(201);
  expect(
    await (await f.ask("ssr-final.json", { headers }, WINDOW_END)).text(),
  ).toBe(body);
});

test("the collector bearer cannot read a stored receipt across the December 6 cutoff", async () => {
  const f = fixture();
  expect((await f.put(smoke("first"))).status).toBe(201);
  expect((await f.ask("smoke.json", { headers }, WRITE_END - 1)).status).toBe(
    200,
  );
  let reads = 0,
    time = WRITE_END - 1;
  const read = f.storage.read;
  f.storage.read = async (key) => {
    reads++;
    time = WRITE_END;
    return read(key);
  };
  const request = () =>
    new Request("https://old-deployment.invalid" + PREFIX + "smoke.json", {
      headers,
    });
  const deps = {
    verifier: sha256(token),
    now: () => time,
    storage: () => f.storage,
  };
  const crossing = await collectReceipt(request(), deps);
  expect(crossing.status).toBe(410);
  expect(await crossing.text()).toBe("");
  const expired = await collectReceipt(request(), deps);
  expect(expired.status).toBe(410);
  expect(reads).toBe(1);
  expect(f.blobs.size).toBe(1);
});
