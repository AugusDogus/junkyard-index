import { expect, test } from "bun:test";
import { Schema } from "effect";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture } from "./observation-capture.ts";
import { readPrivate, requirePrivateDirectory, writeImmutable } from "./observation-files.ts";
import { WINDOW_START, WINDOW_END, EXPIRES } from "./hourly-shadow-inputs.ts";
import { decodeReceipt, sizeLimit, transport } from "./observation-transport.ts";

const roles = { buyer: "a".repeat(64), ssr: "b".repeat(64), receipts: "c".repeat(64) };
const cap = 8192;
const key = "ssr/00.json";
const bytes = Buffer.from('{"version":1}');

const ok = (body: BodyInit) =>
  new Response(body, { headers: { "content-type": "application/json" } });

test("the receipt sink compares exact bytes after an interrupted conditional create", async () => {
  for (const outcome of ["disconnected", 502, 412, 201]) {
    const methods: string[] = [];

    const client = transport(roles, async (url, init) => {
      expect(url.href).toBe(
        `https://junkyardindex.com/api/internal/rewrite/receipts/v1/${WINDOW_START}/ssr/00.json`,
      );
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + roles.receipts);
      const method = init.method ?? "GET";
      methods.push(method);

      if (method === "GET") return ok(bytes);
      expect(new Headers(init.headers).get("if-none-match")).toBe("*");

      if (outcome === "disconnected") throw Error("synthetic lost acknowledgment");

      return new Response(null, { status: Number(outcome) });
    });

    await client.commit(key, bytes, cap);
    expect(methods).toEqual(["PUT", "GET"]);
  }
});

test("conflicting storage is preserved and invalid JSON is never published", async () => {
  const client = transport(roles, async (_url, init) =>
    init.method === "GET" ? ok('{"version":2}') : new Response(null, { status: 412 }),
  );

  await expect(client.commit(key, bytes, cap)).rejects.toThrow("differs");
  expect(() => decodeReceipt(Buffer.from('{"v":1,"v":2}'))).toThrow("canonical");
  expect(() => decodeReceipt(Buffer.from([0xff]))).toThrow("canonical");
});

test("validates byte limits independently of content length and omits raw diagnostic bodies", async () => {
  const huge = transport(roles, async () => ok(new Uint8Array(sizeLimit("ssr") + 1)));
  await expect(huge.source("ssr", 0)).rejects.toThrow("byte cap");
  const denied = transport(roles, async () => new Response("fake-private-string", { status: 403 }));
  await expect(denied.source("buyer", 2)).rejects.toThrow("Observation request returned HTTP 403.");
  await expect(denied.source("buyer", 48)).rejects.toThrow("0 and 47");
});

test("private spool refuses symlinks and different content for an already captured slot", async () => {
  const path = await mkdtemp(join(tmpdir(), "observation-"));

  try {
    await requirePrivateDirectory(path);
    await writeImmutable(path, "hour.json", bytes);
    await writeImmutable(path, "hour.json", bytes);
    await expect(writeImmutable(path, "hour.json", Buffer.from('{"version":2}'))).rejects.toThrow();
    await symlink(join(path, "hour.json"), join(path, "unsafe"));
    await expect(readPrivate(join(path, "unsafe"), cap)).rejects.toThrow();
    await writeFile(join(path, "world-readable"), "");
    await chmod(join(path, "world-readable"), 0o644);
    await expect(readPrivate(join(path, "world-readable"), cap)).rejects.toThrow("mode");
  } finally {
    await rm(path, { force: true, recursive: true });
  }
});

test("a tick before eligibility and a tick at expiry cannot call the source or sink", async () => {
  const path = await mkdtemp(join(tmpdir(), "observation-"));
  let calls = 0;

  const client = transport(roles, async () => {
    calls++;

    return new Response(null, { status: 503 });
  });

  try {
    expect(await capture("buyer", path, client, WINDOW_START + 4319999)).toEqual({
      durableHours: 0,
      final: "pending",
    });
    expect(await capture("ssr", path, client, WINDOW_END + 299999)).toEqual({
      durableHours: 0,
      final: "pending",
    });
    await expect(capture("buyer", path, client, EXPIRES)).rejects.toThrow("expired");
    expect(calls).toBe(0);
  } finally {
    await rm(path, { force: true, recursive: true });
  }
});

test("full SSR capture rehydrates missing files and a replacement runner without repeating source reads", async () => {
  const first = await mkdtemp(join(tmpdir(), "observation-a-"));
  const second = await mkdtemp(join(tmpdir(), "observation-b-"));
  const receipts = new Map<string, string>();
  let sourceReads = 0;

  const client = transport(roles, async (url, init) => {
    const path = url.pathname;

    if (init.method === "POST") {
      sourceReads++;

      const body = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ index: Schema.Natural })),
      )(init.body);

      return ok(
        JSON.stringify({
          version: 1,
          windowStart: WINDOW_START,
          index: body.index,
          from: WINDOW_START + body.index * 3600000,
          capacity: 0,
          records: [],
        }),
      );
    }

    const stored = receipts.get(path);

    if (init.method === "GET")
      return stored === undefined ? new Response(null, { status: 404 }) : ok(stored);

    if (stored !== undefined) return new Response(null, { status: 412 });
    receipts.set(path, await new Response(init.body).text());

    return new Response(null, { status: 201 });
  });

  try {
    const now = WINDOW_END + 300000;
    expect(await capture("ssr", first, client, now)).toEqual({
      durableHours: 48,
      final: "verified",
    });
    expect(sourceReads).toBe(48);
    expect(receipts.size).toBe(49);
    await rm(join(first, "ssr-07.json"));
    await capture("ssr", first, client, now);
    expect(await readPrivate(join(first, "ssr-07.json"), 1024)).not.toBeNull();
    expect(await capture("ssr", second, client, now)).toEqual({
      durableHours: 48,
      final: "verified",
    });
    expect(sourceReads).toBe(48);
    await writeFile(join(first, "ssr-08.json"), "{}");
    await expect(capture("ssr", first, client, now)).rejects.toThrow("has changed");
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});
