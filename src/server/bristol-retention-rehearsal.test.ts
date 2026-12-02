import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decemberRehearsalPath,
  rehearseBristolRetention,
  rehearsalPath,
} from "./bristol-retention-rehearsal";

const token = "a".repeat(64);
const verifier = createHash("sha256").update(token).digest("hex");
const deadline = Date.parse("2026-12-02T00:00:00Z");
const request = (
  path = rehearsalPath,
  method = "POST",
  body?: string,
  bearer = token,
) =>
  new Request("https://example.test" + path, {
    method,
    headers: { authorization: "Bearer " + bearer },
    body,
  });

type Stage = "identity" | "put" | "get" | "archive-put" | "archive-get";
type Fault =
  | "lost-ack"
  | "wrong-put-path"
  | "missing"
  | "wrong-path"
  | "wrong-size"
  | "unknown-size"
  | "bare-put-etag"
  | "weak-put-etag"
  | "weak-get-etag"
  | "wrong-etag"
  | "short"
  | "long"
  | "different"
  | "lost-terminal"
  | "corrupt-archive";

function fixture(
  fault?: Fault,
  { expireAt, encoding }: { expireAt?: Stage; encoding?: string } = {},
) {
  const blobs = new Map<string, Buffer>();
  const archived = new Map<string, Uint8Array>();
  const stages: Stage[] = [];
  let time = deadline - 60000;
  const stage = (name: Stage) => {
    stages.push(name);
    if (name === expireAt) time = deadline;
  };
  const deps: Parameters<typeof rehearseBristolRetention>[1] = {
    verifier,
    production: true,
    now: () => time,
    identity: async () => {
      stage("identity");
      return "verified";
    },
    config: () => ({
      origin: "https://junkyard-index-bristol-archive.augusdogus.workers.dev",
      recoveryKey: Buffer.alloc(32, 7).toString("base64url"),
      blobToken: "fixture-blob",
    }),
    async put(path, body, options) {
      stage("put");
      expect(options).toMatchObject({
        access: "private",
        token: "fixture-blob",
        allowOverwrite: false,
        addRandomSuffix: false,
      });
      if (!Buffer.isBuffer(body)) throw Error("Expected receipt bytes");
      if (blobs.has(path)) throw Error("Already created");
      blobs.set(path, Buffer.from(body));
      if (fault === "lost-ack") throw Error("Lost acknowledgement");
      return {
        pathname: fault === "wrong-put-path" ? "wrong" : path,
        url: path,
        downloadUrl: path,
        contentType: "application/json",
        contentDisposition: "inline",
        etag:
          fault === "bare-put-etag"
            ? "fixture"
            : fault === "weak-put-etag"
              ? 'W/"fixture"'
              : '"fixture"',
      };
    },
    async get(path, options) {
      stage("get");
      expect(options).toMatchObject({
        access: "private",
        token: "fixture-blob",
        useCache: false,
        headers: { "accept-encoding": "identity" },
      });
      const original = blobs.get(path);
      if (
        !original ||
        fault === "missing" ||
        (fault === "lost-terminal" && !path.endsWith("plan.json"))
      )
        return null;
      let body = original;
      if (fault === "short") body = original.subarray(1);
      if (fault === "long") body = Buffer.concat([original, Buffer.from("x")]);
      if (fault === "different") body = Buffer.alloc(original.length, 65);
      return {
        statusCode: 200,
        headers: new Headers(
          encoding ? { "content-encoding": encoding } : undefined,
        ),
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        blob: {
          pathname: fault === "wrong-path" ? "wrong" : path,
          size:
            fault === "unknown-size"
              ? 0
              : original.length + Number(fault === "wrong-size"),
          url: path,
          downloadUrl: path,
          contentType: "application/json",
          contentDisposition: "inline",
          etag:
            fault === "weak-get-etag"
              ? 'W/"fixture"'
              : fault === "wrong-etag"
                ? '"other"'
                : '"fixture"',
          uploadedAt: new Date(),
          cacheControl: "",
        },
      };
    },
    async send(url, init) {
      if (init.method === "PUT") {
        stage("archive-put");
        if (archived.has(url.href)) return new Response(null, { status: 412 });
        if (!(init.body instanceof Uint8Array))
          throw Error("Expected ciphertext");
        archived.set(url.href, new Uint8Array(init.body));
        return new Response(null, { status: 201 });
      }
      stage("archive-get");
      const bytes = archived.get(url.href);
      if (!bytes) return new Response(null, { status: 404 });
      return new Response(
        fault === "corrupt-archive"
          ? new Uint8Array(bytes.length)
          : new Uint8Array(bytes),
        {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(bytes.length),
          },
        },
      );
    },
  };
  return { deps, blobs, archived, stages };
}

test("only the two canned receipts are retained and decrypted on fresh writes and retries", async () => {
  const { deps, blobs, archived } = fixture("lost-ack");
  for (const body of [undefined, ""]) {
    const response = await rehearseBristolRetention(
      request(rehearsalPath, "POST", body),
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      result: "verified",
      verifiedObjects: 2,
      noCredit: true,
    });
  }
  const id = "a9000000-0000-4000-8000-000000000001";
  const prefix = "rewrite/bristol-rehearsal/v2/";
  expect([...blobs.keys()]).toEqual([
    prefix + "plan.json",
    prefix + id + ".json",
  ]);
  expect(
    [...blobs.values()].map((bytes) => JSON.parse(bytes.toString())),
  ).toEqual([
    { kind: "plan", batches: [{ id, rows: 1, dispatches: 1 }] },
    { kind: "terminal", id, attempts: [201] },
  ]);
  expect(archived.size).toBe(2);
});

test("accepts identity readbacks when the PUT ETag is quoted or bare", async () => {
  for (const fault of [undefined, "bare-put-etag"] as const) {
    const { deps, archived } = fixture(fault, { encoding: "identity" });
    const response = await rehearseBristolRetention(request(), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: "verified",
      verifiedObjects: 2,
      noCredit: true,
    });
    expect(archived.size).toBe(2);
  }
});

test("rejects compressed responses even if decoded bytes and metadata match", async () => {
  for (const fault of [
    undefined,
    "unknown-size",
    "wrong-path",
    "different",
    "short",
    "long",
  ] as const) {
    const { deps, archived } = fixture(fault, { encoding: "br" });
    const response = await rehearseBristolRetention(request(), deps);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      result: "incomplete",
      verifiedObjects: 0,
      noCredit: true,
    });
    expect(archived.size).toBe(0);
  }
});

test("rejects invalid routes, input, credentials and expired requests before project I/O", async () => {
  const { deps, stages } = fixture();
  const declaredBody = request();
  declaredBody.headers.set("content-length", "1");
  for (const [input, config, code] of [
    [request(), { ...deps, production: false }, 404],
    [request(), { ...deps, verifier: undefined }, 404],
    [request(rehearsalPath, "POST", undefined, "b".repeat(64)), deps, 404],
    [request(rehearsalPath + "/other"), deps, 404],
    [request(rehearsalPath + "?path=other"), deps, 400],
    [request(rehearsalPath, "GET"), deps, 400],
    [request(rehearsalPath, "POST", "{}"), deps, 400],
    [declaredBody, deps, 400],
    [request(), { ...deps, now: () => deadline }, 410],
  ] as const) {
    const response = await rehearseBristolRetention(input, config);
    expect(response.status).toBe(code);
    expect(await response.json()).toMatchObject({
      verifiedObjects: 0,
      noCredit: true,
    });
  }
  expect(stages).toEqual([]);
});

test("requires verified workload and valid archive configuration before writing either receipt", async () => {
  const { deps, stages } = fixture();
  const res = await rehearseBristolRetention(request(), {
    ...deps,
    identity: async () => {
      throw Error("sensitive identity");
    },
  });
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({
    result: "unverified-workload",
    verifiedObjects: 0,
    noCredit: true,
  });
  for (const invalid of [
    { blobToken: undefined },
    { origin: undefined },
    { origin: "https://other.test" },
    { recoveryKey: undefined },
    { recoveryKey: "a".repeat(43) },
  ]) {
    const reply = await rehearseBristolRetention(request(), {
      ...deps,
      config: () => ({ ...deps.config(), ...invalid }),
    });
    expect(reply.status).toBe(503);
    expect(await reply.json()).toEqual({
      result: "unconfigured",
      verifiedObjects: 0,
      noCredit: true,
    });
  }
  expect(stages.every((s) => s === "identity")).toBe(true);
});

test("fails closed on bad source acknowledgements, readback or ciphertext with aggregate counts only", async () => {
  for (const fault of [
    "wrong-put-path",
    "missing",
    "wrong-path",
    "wrong-size",
    "unknown-size",
    "weak-put-etag",
    "weak-get-etag",
    "wrong-etag",
    "short",
    "long",
    "different",
    "lost-terminal",
    "corrupt-archive",
  ] as const) {
    const { deps, archived } = fixture(fault);
    const response = await rehearseBristolRetention(request(), deps);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      result: "incomplete",
      verifiedObjects: fault === "lost-terminal" ? 1 : 0,
      noCredit: true,
    });
    expect(archived.size).toBe(
      fault === "lost-terminal" || fault === "corrupt-archive" ? 1 : 0,
    );
  }
});

test("expiry at each network boundary prevents the next side effect and success", async () => {
  const ordered = [
    "identity",
    "put",
    "get",
    "archive-put",
    "archive-get",
  ] as const;
  for (const stage of ordered) {
    const { deps, stages } = fixture(undefined, { expireAt: stage });
    const response = await rehearseBristolRetention(request(), deps);
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({
      result: "expired",
      verifiedObjects: 0,
      noCredit: true,
    });
    expect(stages).toEqual(ordered.slice(0, ordered.indexOf(stage) + 1));
  }
});

test("the December rehearsal has separate objects and never reopens the expired route", async () => {
  const { deps, blobs, archived } = fixture();
  deps.now = () => deadline + 1;
  expect((await rehearseBristolRetention(request(), deps)).status).toBe(410);
  expect((await rehearseBristolRetention(request(), deps, "v3")).status).toBe(
    404,
  );
  expect(
    (await rehearseBristolRetention(request(decemberRehearsalPath), deps))
      .status,
  ).toBe(404);
  const run = () =>
    rehearseBristolRetention(request(decemberRehearsalPath), deps, "v3");
  expect(await (await run()).json()).toEqual({
    result: "verified",
    verifiedObjects: 2,
    noCredit: true,
  });
  expect(
    [...blobs.keys()].every((name) =>
      name.startsWith("rewrite/bristol-rehearsal/v3/"),
    ),
  ).toBe(true);
  expect(archived.size).toBe(2);
  deps.now = () => Date.parse("2026-12-03T00:00:00Z");
  expect((await run()).status).toBe(410);
});
