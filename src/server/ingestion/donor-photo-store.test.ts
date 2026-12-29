import { expect, test } from "bun:test";
import sharp from "sharp";
import { DonorPhotoStore } from "./donor-photo-store";

const jpeg = await sharp({
  create: { width: 4, height: 4, channels: 3, background: "blue" },
})
  .jpeg()
  .toBuffer();

/** The internal photo API over a map. `failures` answer the first requests. */
function photoApi(
  options: { onPut?: "discard" | "corrupt"; failures?: number[] } = {},
) {
  const failures = [...(options.failures ?? [])];
  const objects = new Map<string, { body: Uint8Array; type: string }>();
  const calls: string[] = [];
  const delays: number[] = [];
  const answer = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    calls.push(`${init.method} ${pathname}`);
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer test-token");
    const failure = failures.shift();
    if (failure !== undefined) return new Response(null, { status: failure });
    if (init.method === "PUT") {
      const body = new Uint8Array(await new Response(init.body).arrayBuffer());
      if (options.onPut !== "discard")
        objects.set(pathname, {
          body: options.onPut === "corrupt" ? Buffer.from("broken") : body,
          type: headers.get("content-type") ?? "",
        });
      return new Response(null, { status: 204 });
    }
    const stored = objects.get(pathname);
    if (!stored) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(stored.body), {
      headers: { "content-type": stored.type },
    });
  };
  const store = DonorPhotoStore.remoteR2({
    url: "https://photos.example/",
    token: "test-token",
    fetchFn: Object.assign(answer, { preconnect: fetch.preconnect }),
    delayFn: async (ms) => {
      delays.push(ms);
    },
  });
  return { store, objects, calls, delays };
}
const photoPath = (hash: string) => `/internal/donor-photos/${hash}`;

test("a saved photo is read back before its hash is returned", async () => {
  const { store, calls } = photoApi();
  const hash = await store.save(jpeg);
  expect(calls).toEqual([`PUT ${photoPath(hash)}`, `GET ${photoPath(hash)}`]);
  expect((await store.load(hash))?.bytes).toEqual(jpeg);
  const count = calls.length;
  expect(await store.load("../handoff/private")).toBeNull();
  expect(calls).toHaveLength(count);
});

test("a PNG keeps its MIME and original bytes", async () => {
  const { store } = photoApi();
  const png = await sharp(jpeg).png().toBuffer();
  const stored = await store.load(await store.save(png));
  expect(stored?.mime).toBe("image/png");
  expect(stored?.bytes).toEqual(png);
});

test.each(["discard", "corrupt"] as const)(
  "no hash is returned after a write the store would %s",
  async (onPut) => {
    const { store, calls } = photoApi({ onPut });
    await expect(store.save(jpeg)).rejects.toThrow();
    expect(calls).toHaveLength(2);
  },
);

test("rejects a decodable replacement image under an existing content hash", async () => {
  const { store, objects } = photoApi();
  const hash = await store.save(jpeg);
  objects.set(photoPath(hash), {
    body: await sharp(jpeg).negate().jpeg().toBuffer(),
    type: "image/jpeg",
  });
  await expect(store.load(hash)).rejects.toThrow("content hash");
});

test("a photo URL reference never returns a missing or corrupt image", async () => {
  const { store, objects } = photoApi();
  const url = "https://yard.example/donor.jpg";
  expect(await store.findByUrl(url)).toBeNull();
  const hash = await store.save(jpeg);
  await store.rememberUrl(url, hash);
  expect(await store.findByUrl(url)).toBe(hash);
  expect(await store.findByUrl(url + "?v=2")).toBeNull();
  objects.delete(photoPath(hash));
  expect(await store.findByUrl(url)).toBeNull();
  objects.set(photoPath(hash), {
    body: Buffer.from("broken"),
    type: "image/jpeg",
  });
  await expect(store.findByUrl(url)).rejects.toThrow();
});

test("a transient failure is retried and a refusal is not", async () => {
  const flaky = photoApi({ failures: [503, 429] });
  await flaky.store.save(jpeg);
  expect(flaky.calls).toHaveLength(4);
  expect(flaky.delays).toEqual([250, 750]);

  const down = photoApi({ failures: [503, 503, 503] });
  await expect(down.store.save(jpeg)).rejects.toThrow("HTTP 503");
  expect(down.calls).toHaveLength(3);

  const refused = photoApi({ failures: [401] });
  await expect(refused.store.save(jpeg)).rejects.toThrow("HTTP 401");
  expect(refused.calls).toHaveLength(1);
});
