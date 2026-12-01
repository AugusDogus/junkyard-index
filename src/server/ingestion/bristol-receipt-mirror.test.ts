import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  bristolMirrorAccessKey,
  bristolMirrorConfig,
  readBristolMirror,
  verifyBristolMirror,
} from "./bristol-receipt-mirror";

const origin = "https://junkyard-index-bristol-archive.augusdogus.workers.dev";
const key = Buffer.alloc(32, 13);
const config = bristolMirrorConfig(origin, key.toString("base64url"));
const prefix =
  "rewrite/bristol-deliveries/v1/" + "a".repeat(64) + "/" + randomUUID() + "/";
const name = prefix + "plan.json";
const body = Buffer.from('{"kind":"plan","batches":[]}');
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function storage(loseAck = false) {
  const objects = new Map<string, Buffer>();
  const methods: string[] = [];
  const send = async (url: URL, init: RequestInit) => {
    const method = init.method ?? "";
    methods.push(method);
    expect(url.origin).toBe(origin);
    expect(url.pathname).toMatch(
      /^\/v1\/bristol-archive\/(receipt|rehearsal|day)\/[a-f0-9]{64}$/,
    );
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer " + bristolMirrorAccessKey(key),
    );
    expect(init.redirect).toBe("error");
    const existing = objects.get(url.href);
    if (method === "PUT") {
      if (existing) return new Response(null, { status: 412 });
      const wire = Buffer.from(await new Response(init.body).arrayBuffer());
      objects.set(url.href, wire);
      if (loseAck) throw Error("Write acknowledgement lost");
      return new Response(null, { status: 201 });
    }
    expect(init.cache).toBe("no-store");
    return existing
      ? new Response(new Uint8Array(existing), {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(existing.length),
          },
        })
      : new Response(null, { status: 404 });
  };
  return { objects, methods, send };
}

test("lost and duplicate PUTs authenticate the original immutable bytes on independent GET", async () => {
  const r2 = storage(true);
  const first = await verifyBristolMirror(
    config,
    "receipt",
    name,
    body,
    r2.send,
  );
  const second = await verifyBristolMirror(
    config,
    "receipt",
    name,
    body,
    r2.send,
  );
  expect(first).toEqual(second);
  const wire = [...r2.objects.values()][0];
  if (!wire) throw Error("Expected retained ciphertext");
  expect(first.plaintextSha256).toBe(sha(body));
  expect(first.ciphertextSha256).toBe(sha(wire));
  expect(wire.includes(body)).toBe(false);
  expect(wire.includes(name)).toBe(false);
  expect(await readBristolMirror(config, name, body, r2.send)).toEqual(first);
  expect(r2.methods).toEqual(["PUT", "GET", "PUT", "GET", "GET"]);
  await expect(
    verifyBristolMirror(
      config,
      "receipt",
      name,
      Buffer.from("changed"),
      r2.send,
    ),
  ).rejects.toThrow();
});

test("unsigned, misplaced, truncated and malformed bytes cannot verify", async () => {
  const r2 = storage();
  await verifyBristolMirror(config, "receipt", name, body, r2.send);
  const [saved] = r2.objects.values();
  if (!saved) throw Error("Expected ciphertext");
  const altered = async () =>
    new Response(new Uint8Array(saved), {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(saved.length),
      },
    });
  await expect(
    readBristolMirror(config, prefix + randomUUID() + ".json", body, altered),
  ).rejects.toThrow();
  for (const length of [
    "1",
    "9000000",
    String(saved.length - 1),
    String(saved.length + 1),
  ]) {
    await expect(
      readBristolMirror(
        config,
        name,
        body,
        async () =>
          new Response(new Uint8Array(saved), {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": length,
            },
          }),
      ),
    ).rejects.toThrow();
  }
  const before = r2.methods.length;
  await expect(
    verifyBristolMirror(config, "rehearsal", name, body, r2.send),
  ).rejects.toThrow();
  await expect(
    readBristolMirror(
      config,
      "rewrite/bristol-rehearsal/v2/plan.json",
      body,
      r2.send,
    ),
  ).rejects.toThrow();
  expect(r2.methods.length).toBe(before);
  for (const other of [
    origin + ".example",
    origin + "/x",
    origin + "?x=1",
    origin.replace("https", "http"),
  ])
    expect(() =>
      bristolMirrorConfig(other, key.toString("base64url")),
    ).toThrow();
});
