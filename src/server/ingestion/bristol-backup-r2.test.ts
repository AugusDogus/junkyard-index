import { expect, test } from "bun:test";
import { bristolR2Backup } from "./bristol-backup-r2";

const day = "2026-12-02",
  bucket = "junkyard-index-rewrite-crawlreports-parallel-test";
const origin =
  "https://2eb48085dd191ee2016d4a0d28498a68.r2.cloudflarestorage.com";
const path = "/" + bucket + "/bristol-backups/v1/" + day + ".bin";
const read =
  origin +
  path +
  "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=" +
  "f".repeat(64) +
  "&X-Amz-SignedHeaders=host";
const write = read + "%3Bif-none-match";
const body = Buffer.alloc(43, 7);

test("can only create and independently read the fixed ciphertext object", async () => {
  const methods: string[] = [];
  const store = bristolR2Backup(day, bucket, write, read, async (url, init) => {
    methods.push(init?.method ?? "");
    expect(init?.redirect).toBe("error");
    if (init?.method === "PUT") {
      expect(String(url)).toBe(write);
      expect(init.headers).toEqual({ "if-none-match": "*" });
      return new Response(null, { status: 412 });
    }
    expect(String(url)).toBe(read);
    return new Response(body, {
      headers: { "content-length": String(body.length) },
    });
  });
  await store.create(day, body);
  expect(await store.read(day)).toEqual(body);
  expect(methods).toEqual(["PUT", "GET"]);
  await expect(store.read("2026-12-03")).rejects.toThrow();
});

test("rejects other stores, unsigned overwrites, unexpected paths and partial or expanded readback", async () => {
  for (const url of [
    read,
    write.replace(origin, "https://foreign.example"),
    write.replace(bucket, "another-store"),
    write.replace(day, "2026-12-03"),
    write + "#other",
  ])
    expect(() => bristolR2Backup(day, bucket, url, read)).toThrow();
  for (const n of [0, body.length - 1, body.length + 1, 4 * 1024 * 1024 + 1]) {
    const store = bristolR2Backup(
      day,
      bucket,
      write,
      read,
      async () =>
        new Response(body, { headers: { "content-length": String(n) } }),
    );
    await expect(store.read(day)).rejects.toThrow();
  }
});
