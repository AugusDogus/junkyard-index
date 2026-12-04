import { expect, test } from "bun:test";
import { sha256, type ReceiptStorage } from "../rewrite-receipts/storage";
import {
  NEXT_SEARCH_WINDOW,
  FIRST_SEARCH_WINDOW,
} from "~/lib/search-observation-period";
import { receiptWindow } from "../rewrite-receipts/window";
import { WRITE_END, HOUR } from "../rewrite-receipts/receipt";
import { sampleHour, sampleCommand, ready, vin, spec } from "./fixtures";
import { candidatePrefix, serveCandidate } from "./relay";
import type { SlotLedger } from "./ledger";
import { pinnedStage } from "./stage";

const version = "ced72539-0a83-4719-b30e-faabf4ce19a2",
  token = "e".repeat(64);
const origin =
  "https://junkyard-index-rewrite-api-parallel-example.augusdogus.workers.dev";
function fixture(
  source = sampleHour(),
  workerVersion = version,
  verifiedNewestVersion?: string,
) {
  const start = source.windowStart,
    hour = Buffer.from(JSON.stringify(source)),
    cmd = sampleCommand(source);
  const bodies = new Map<string, Uint8Array<ArrayBuffer>>([
    ["buyer/00.json", hour],
  ]);
  const claims = new Map<number, { owner: string; digest: string | null }>();
  const admissions = new Map<number, string>();
  const unavailable = async (): Promise<never> => {
    throw Error("unexpected ordinary write");
  };
  const storage: ReceiptStorage = {
    state: async (key) =>
      key === "buyer/00.json" ? "stored:" + sha256(hour) : null,
    read: async (k) => bodies.get(k) ?? null,
    create: async (k, b) => {
      if (bodies.has(k)) throw Error();
      bodies.set(k, b);
    },
    states: unavailable,
    reserve: unavailable,
    commit: unavailable,
  };
  const ledger: SlotLedger = {
    admit: async (index, buyer) => {
      if (admissions.has(index)) return false;
      admissions.set(index, buyer);
      return true;
    },
    admitted: async (index, buyer) => admissions.get(index) === buyer,
    reserve: async (_i, s, c) => {
      const prev = claims.get(s);
      if (prev)
        return prev.owner === c ? (prev.digest ?? "pending") : "refused";
      claims.set(s, { owner: c, digest: null });
      return "fresh";
    },
    finish: async (_i, s, c, d) => {
      const a = claims.get(s);
      if (!a || a.owner !== c || (a.digest && a.digest !== d)) return false;
      a.digest = d;
      return true;
    },
    digests: async () =>
      Array.from({ length: 16 }, (_, s) => claims.get(s)?.digest ?? null),
  };
  const calls: { url: URL; options: RequestInit }[] = [];
  let time = source.source.capturedAt;
  let broken = false;
  const stage = pinnedStage(origin, workerVersion, "c".repeat(64), {
    verifiedNewestVersion,
    send: async (url, options) => {
      calls.push({ url, options });
      if (broken) throw Error("interrupted");
      return Response.json({
        nbHits: 1,
        hits: [{ objectID: vin, source: "row52", private: true }],
        extra: "excluded",
      });
    },
  });
  const ask = (path: string, init: RequestInit) =>
    serveCandidate(
      new Request(candidatePrefix(start) + path, init),
      {
        now: () => time,
        verifier: sha256(token),
        storage: () => storage,
        ledger: () => ledger,
        stage: () => stage,
      },
      start,
    );
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
  const post = (c: typeof cmd = cmd) =>
    ask("replay", { method: "POST", headers, body: JSON.stringify(c) });
  return {
    post,
    ask,
    calls,
    ledger,
    bodies,
    storage,
    cmd,
    headers,
    hour,
    fail: () => {
      broken = true;
    },
    setTime: (ms: number) => {
      time = ms;
    },
  };
}

test("confines replay to sealed locators, the exact pinned Worker and a single durable receipt", async () => {
  const f = fixture();
  const responses = await Promise.all([f.post(), f.post()]);
  expect(responses.some((r) => r.status === 200)).toBe(true);
  const result = await f.post();
  expect(result.status).toBe(200);
  const text = await result.text();
  const reply = JSON.parse(text);
  expect(Object.keys(reply)).toEqual([
    "version",
    "windowStart",
    "index",
    "buyerSha256",
    "slot",
    "challenge",
    "requestSha256",
    "workerVersion",
    "startedAt",
    "finishedAt",
    "result",
  ]);
  expect(Object.keys(reply.result)).toEqual(["nbHits", "hits", "elapsedMs"]);
  expect(text).not.toContain("excluded");
  expect(text).not.toContain("private");
  expect(reply.result.hits).toEqual([{ objectID: vin, source: "row52" }]);
  expect(await (await f.post()).text()).toBe(text);
  expect((await f.post({ ...f.cmd, challenge: "1".repeat(64) })).status).toBe(
    409,
  );
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]?.url.href).toBe(
    "https://ced72539-junkyard-index-rewrite-api-parallel-example.augusdogus.workers.dev/internal/search",
  );
  expect(f.calls[0]?.options.redirect).toBe("error");
  expect(JSON.parse(String(f.calls[0]?.options.body))).toEqual(spec);
  expect(
    await (await f.ask("slots/00.json", { headers: f.headers })).json(),
  ).toEqual([sha256(text), ...Array(15).fill(null)]);
  expect(
    await (await f.ask("buyer/00.json", { headers: f.headers })).text(),
  ).toBe(f.hour.toString("utf8"));
});

test("does not resend after an interrupted Worker and recovers a lost Blob acknowledgement", async () => {
  const failed = fixture();
  failed.fail();
  expect((await failed.post()).status).toBe(503);
  expect((await failed.post()).status).toBe(409);
  expect(failed.calls.length).toBe(1);
  const recover = fixture();
  const commit = recover.ledger.finish;
  let first = true;
  recover.ledger.finish = async (...args) => {
    if (first) {
      first = false;
      throw Error("lost acknowledgement");
    }
    return commit(...args);
  };
  expect((await recover.post()).status).toBe(503);
  expect((await recover.post()).status).toBe(200);
  expect(recover.calls.length).toBe(1);
  recover.bodies.set("candidate-slots/00/00.json", Buffer.from("{}"));
  expect((await recover.post()).status).toBe(503);
});

const newestHour = () => sampleHour(NEXT_SEARCH_WINDOW, "vehicles_newest", "");
const primaryDigest =
  "7f2327738e414f2d565285411a7c6b9e684f48cf11e625f76ef27543a5c47e61";
const newestDigest =
  "1160c11757efda77b12dd455412106a095b846b9aa5167642ed37f0b4e04a093";

test("dispatches the corroborated newest sort once with its sealed buyer exclusions", async () => {
  const source = sampleHour(NEXT_SEARCH_WINDOW, "vehicles_newest", "", ["pyp"]);
  const f = fixture(source, version, version);
  const command = {
    ...f.cmd,
    requestSha256:
      "e39a5d152647903c67db6589a8e7701920d4454fc3ee32768dd34b62175f9037",
  };
  expect(
    (
      await f.post({
        ...command,
        requestSha256:
          "fff9eae6049fc68371db26ffe9dbbbe93219f927feadafa49dc02771b8ec6cd4",
      })
    ).status,
  ).toBe(409);
  expect(
    (await f.post({ ...command, requestSha256: newestDigest })).status,
  ).toBe(409);
  expect((await f.post(command)).status).toBe(200);
  const retry = await f.post(command);
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({
    requestSha256: command.requestSha256,
    workerVersion: version,
  });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]?.url.pathname).toBe("/internal/buyer-search");
  expect(JSON.parse(String(f.calls[0]?.options.body))).toEqual({
    access: { tier: "full", hiddenSources: ["pyp"] },
    spec: { ...spec, terms: [], sort: "newest" },
  });

  const log = source.logs.logs[0];
  if (!log) throw Error("Missing fixture log");
  log.requestBody = log.requestBody.replace("vehicles_newest", "vehicles");
  const uncorroborated = fixture(source, version, version);
  expect(
    (
      await uncorroborated.post({
        ...uncorroborated.cmd,
        requestSha256: command.requestSha256,
      })
    ).status,
  ).toBe(409);
  expect(uncorroborated.calls).toHaveLength(0);
});

test("keeps original observer pins bound to the historical digest and Worker body", async () => {
  for (const pin of [
    "d4ca41e0-0adf-48ff-978b-e01bee7105b6",
    "8ffd47db-5177-4349-8ffa-547381e6416f",
  ]) {
    const f = fixture(newestHour(), pin, pin);
    expect(
      (await f.post({ ...f.cmd, requestSha256: newestDigest })).status,
    ).toBe(409);
    const command = { ...f.cmd, requestSha256: primaryDigest };
    const first = await f.post(command);
    expect(first.status).toBe(200);
    expect(await (await f.post(command)).text()).toBe(await first.text());
    expect(f.calls).toHaveLength(1);
    expect(JSON.parse(String(f.calls[0]?.options.body))).toEqual({
      ...spec,
      terms: [],
    });
  }
});

test("refuses newest on unverified and incompatible Workers before reserving a slot", async () => {
  const incompatible = "7bad01e2-7251-42cd-b133-385ee9fb6daf";
  for (const f of [
    fixture(newestHour(), version),
    fixture(newestHour(), version, incompatible),
    fixture(newestHour(), incompatible, incompatible),
  ]) {
    for (const requestSha256 of [newestDigest, primaryDigest])
      expect((await f.post({ ...f.cmd, requestSha256 })).status).toBe(409);
    expect(f.calls).toHaveLength(0);
    expect(
      await f.ledger.reserve(0, 0, "another claim", "another predicate"),
    ).toBe("fresh");
  }
});

test("checks audience, exact paths, compact bounded bodies, eligibility and expiry before forwarding", async () => {
  const f = fixture();
  expect((await f.ask("replay", { method: "POST", body: "{}" })).status).toBe(
    401,
  );
  for (const path of [
    "slots/48.json",
    "buyer/0.json",
    "buyer/00.json?url=x",
    "../elsewhere",
  ])
    expect((await f.ask(path, { headers: f.headers })).status).toBe(404);
  expect(
    (
      await f.ask("replay", {
        method: "POST",
        headers: f.headers,
        body: "x".repeat(513),
      })
    ).status,
  ).toBe(413);
  expect(
    (
      await f.ask("replay", {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify({ ...f.cmd, query: "arbitrary" }),
      })
    ).status,
  ).toBe(400);
  expect(
    (await f.post({ ...f.cmd, requestSha256: "0".repeat(64) })).status,
  ).toBe(409);
  f.setTime(ready - 1);
  expect((await f.post()).status).toBe(409);
  f.setTime(WRITE_END);
  expect((await f.post()).status).toBe(410);
  expect(f.calls.length).toBe(0);
  expect(() =>
    pinnedStage("https://foreign.invalid", version, token),
  ).toThrow();
});

test("admits one independent SQL measurement per sealed buyer even after an uncertain acknowledgement", async () => {
  const f = fixture();
  const { version, windowStart, index, buyerSha256 } = f.cmd;
  const command = { version, windowStart, index, buyerSha256 };
  const post = (value: unknown) =>
    f.ask("admit", {
      method: "POST",
      headers: f.headers,
      body: JSON.stringify(value),
    });
  expect((await post({ ...command, query: "extra" })).status).toBe(400);
  expect((await post({ ...command, buyerSha256: "d".repeat(64) })).status).toBe(
    409,
  );
  expect(
    (
      await f.ask("admit", {
        method: "POST",
        headers: { ...f.headers, authorization: "Bearer " + "0".repeat(64) },
        body: JSON.stringify(command),
      })
    ).status,
  ).toBe(401);
  const apply = f.ledger.admit;
  f.ledger.admit = async (...args) => {
    await apply(...args);
    throw Error("lost acknowledgement");
  };
  expect((await post(command)).status).toBe(409);
  f.ledger.admit = apply;
  expect((await post(command)).status).toBe(409);
  const fresh = fixture();
  const batch = await Promise.all(
    Array.from({ length: 8 }, () =>
      fresh.ask("admit", {
        method: "POST",
        headers: fresh.headers,
        body: JSON.stringify(command),
      }),
    ),
  );
  expect(batch.filter((r) => r.status === 201)).toHaveLength(1);
  expect(batch.filter((r) => r.status === 409)).toHaveLength(7);
  expect(fresh.calls).toHaveLength(0);
});

test("December 3 replays only its sealed hour and spends a single slot across retries", async () => {
  const f = fixture(sampleHour(NEXT_SEARCH_WINDOW));
  const next = receiptWindow(NEXT_SEARCH_WINDOW);
  const firstCommand = sampleCommand();
  f.setTime(next.start + HOUR + 719999);
  expect((await f.post()).status).toBe(409);
  f.setTime(next.start + HOUR + 720000);
  expect((await f.post(firstCommand)).status).toBe(400);
  const { version, index, buyerSha256 } = firstCommand;
  expect(
    (
      await f.ask("admit", {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify({
          version,
          index,
          buyerSha256,
          windowStart: FIRST_SEARCH_WINDOW,
        }),
      })
    ).status,
  ).toBe(400);
  expect(
    (await f.post({ ...f.cmd, buyerSha256: firstCommand.buyerSha256 })).status,
  ).toBe(409);
  expect(f.calls).toHaveLength(0);
  const replies = await Promise.all([f.post(), f.post()]);
  expect(replies.some((r) => r.status === 200)).toBe(true);
  const bytes = await (await f.post()).text();
  expect(JSON.parse(bytes).windowStart).toBe(next.start);
  expect(
    await (await f.ask("slots/00.json", { headers: f.headers })).json(),
  ).toEqual([sha256(bytes), ...Array(15).fill(null)]);
  f.setTime(next.writeEnd);
  expect((await f.post()).status).toBe(410);
  expect((await f.ask("buyer/00.json", { headers: f.headers })).status).toBe(
    410,
  );
  expect(f.calls).toHaveLength(1);
});

test("foreign window URLs and commands never open the candidate dependencies", async () => {
  const start = NEXT_SEARCH_WINDOW;
  let opened = 0;
  const unexpected = (): never => {
    opened++;
    throw Error("unexpected candidate dependency");
  };
  const token = "a".repeat(64);
  const deps = {
    verifier: sha256(token),
    now: () => start + 2 * HOUR,
    storage: unexpected,
    ledger: unexpected,
    stage: unexpected,
  };
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    "if-none-match": "*",
  };
  const origin = candidatePrefix(start);
  const other = candidatePrefix(FIRST_SEARCH_WINDOW);
  for (const url of [
    other + "buyer/00.json",
    origin.replace(String(start), "1796256000001") + "slots/00.json",
  ]) {
    expect(
      (await serveCandidate(new Request(url, { headers }), deps, start)).status,
    ).toBe(404);
  }
  const command = sampleCommand();
  for (const [path, body, method] of [
    ["replay", JSON.stringify(command), "POST"],
    [
      "admit",
      JSON.stringify({
        version: 1,
        windowStart: command.windowStart,
        index: 0,
        buyerSha256: command.buyerSha256,
      }),
      "POST",
    ],
    [
      "candidate/00.json",
      JSON.stringify({ windowStart: command.windowStart }),
      "PUT",
    ],
  ] as const) {
    expect(
      (
        await serveCandidate(
          new Request(origin + path, { headers, method, body }),
          deps,
          start,
        )
      ).status,
    ).toBe(400);
  }
  expect(opened).toBe(0);
});
