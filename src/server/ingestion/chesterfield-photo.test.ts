import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import sharp from "sharp";
import {
  CHESTERFIELD_EXPIRED_PHOTO_COOLDOWN_MS,
  ChesterfieldPhotoUnavailable,
  chesterfieldPhotoExpiry,
  chesterfieldPhotoIdentity,
  preserveChesterfieldPhoto,
} from "./chesterfield-photo";
import { DonorPhotoStore } from "./donor-photo-store";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";

const originalFetch = globalThis.fetch;
function respond(
  handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
) {
  globalThis.fetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect,
  });
}
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const token = (pur: string, message: string, exp: string | null) =>
  Buffer.from(JSON.stringify({ _rails: { pur, message, exp } })).toString(
    "base64url",
  ) +
  "--" +
  "a".repeat(40);
const reference = (exp = "2026-11-12T07:00:00Z") =>
  "https://api.yardsmartapp.com/rails/active_storage/representations/redirect/" +
  token("blob_id", "native-blob-message", exp) +
  "/" +
  token("variation", "native-variation-message", null) +
  "/image.jpg";
const jpeg = await sharp({
  create: { width: 8, height: 8, channels: 3, background: "green" },
})
  .jpeg()
  .toBuffer();
const gate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;

test("retains native signatures through the verified redirect and preserves source bytes", async () => {
  const raw = reference();
  const s3 =
    "https://cap-uploads-production.s3.amazonaws.com/native-object?X-Amz-Signature=published";
  const requests: string[] = [];
  respond(async (input, init) => {
    expect(crawlYardForOrigin(new URL(String(input)).origin)).toBe("Fort Lee");
    requests.push(String(input));
    expect(init?.redirect).toBe("manual");
    return requests.length === 1
      ? new Response(null, { status: 302, headers: { location: s3 } })
      : new Response(new Uint8Array(jpeg), {
          headers: { "content-type": "image/jpeg" },
        });
  });
  const store = DonorPhotoStore.memory();
  const hash = await crawlTraffic.run(new CrawlTraffic(), () =>
    Effect.runPromise(preserveChesterfieldPhoto(raw, store, gate, "Fort Lee")),
  );
  expect(requests).toEqual([raw, s3]);
  expect((await store.load(hash))?.bytes).toEqual(jpeg);
});

test("compares stable blob identity without changing published expiry signatures", () => {
  expect(chesterfieldPhotoIdentity(reference())).toBe("native-blob-message");
  expect(chesterfieldPhotoIdentity(reference("2026-11-13T07:00:00Z"))).toBe(
    "native-blob-message",
  );
  for (const raw of [
    reference() + "?unsigned=1",
    reference().replace("https:", "http:"),
    reference().replace("api.yardsmartapp.com", "user@api.yardsmartapp.com"),
    reference().replace("representations/redirect", "blobs/redirect"),
  ])
    expect(chesterfieldPhotoIdentity(raw)).toBeNull();
  expect(
    chesterfieldPhotoIdentity(
      reference().replace("image.jpg", "17919925666431451120448470428927.jpg"),
    ),
  ).toBe("native-blob-message");
});

test.each([
  "http://api.yardsmartapp.com/image.jpg",
  "https://cap-uploads-production.s3.amazonaws.com.evil.example/image.jpg",
  "https://api.yardsmartapp.com:8443/image.jpg",
  "https://user:password@api.yardsmartapp.com/image.jpg",
  "http://127.0.0.1/private",
])(
  "refuses redirect outside the verified HTTPS hosts: %s",
  async (location) => {
    let requests = 0;
    respond(async () => {
      requests++;
      return new Response(null, { status: 302, headers: { location } });
    });
    await expect(
      Effect.runPromise(
        preserveChesterfieldPhoto(reference(), DonorPhotoStore.memory(), gate),
      ),
    ).rejects.toThrow("unverified");
    expect(requests).toBe(1);
  },
);

test("defers expired 404 references without synthesizing or fetching replacement URLs", async () => {
  let requests = 0;
  let writes = 0;
  respond(async () => {
    requests++;
    return new Response("expired", {
      status: 404,
      headers: { "content-type": "text/html" },
    });
  });
  const outcome = await Effect.runPromise(
    Effect.either(
      preserveChesterfieldPhoto(
        reference("2026-11-12T07:00:00Z"),
        {
          ...DonorPhotoStore.memory(),
          async save() {
            writes++;
            return "a".repeat(64);
          },
          async load() {
            return null;
          },
        },
        gate,
        "Fort Lee",
        "000000087968",
        { now: () => Date.parse("2026-11-12T07:15:00Z") },
      ),
    ),
  );
  expect(outcome._tag).toBe("Left");
  if (outcome._tag !== "Left") throw new Error("Expected deferral");
  expect(outcome.left).toBeInstanceOf(ProviderRefusedDeferred);
  const deferral = ProviderChunkClock.deferralOf(outcome.left);
  expect(deferral).not.toBeNull();
  expect(ProviderChunkClock.cooldownOf(deferral!)?.delayMs).toBe(
    CHESTERFIELD_EXPIRED_PHOTO_COOLDOWN_MS,
  );
  expect(requests).toBe(1);
  expect(writes).toBe(0);
});

test("classifies non-expired 404 donor photos as unavailable without retrying", async () => {
  let requests = 0;
  respond(async () => {
    requests++;
    return new Response("not found", {
      status: 404,
      headers: { "content-type": "text/html" },
    });
  });
  expect(chesterfieldPhotoExpiry(reference("2099-01-01T00:00:00Z"))).toBe(
    Date.parse("2099-01-01T00:00:00Z"),
  );
  const outcome = await Effect.runPromise(
    Effect.either(
      preserveChesterfieldPhoto(
        reference("2099-01-01T00:00:00Z"),
        DonorPhotoStore.memory(),
        gate,
        "Fort Lee",
        "000000087968",
        { now: () => Date.parse("2026-12-18T14:00:00Z") },
      ),
    ),
  );
  expect(outcome._tag).toBe("Left");
  if (outcome._tag !== "Left") throw new Error("Expected unavailable");
  expect(outcome.left).toBeInstanceOf(ChesterfieldPhotoUnavailable);
  expect(requests).toBe(1);
});

test("retries transient ECONNRESET photo errors before succeeding", async () => {
  let requests = 0;
  respond(async () => {
    requests++;
    if (requests === 1) throw new Error("ECONNRESET");
    return new Response(new Uint8Array(jpeg), {
      headers: { "content-type": "image/jpeg" },
    });
  });
  const store = DonorPhotoStore.memory();
  const hash = await Effect.runPromise(
    preserveChesterfieldPhoto(
      reference("2099-01-01T00:00:00Z"),
      store,
      gate,
      "Fort Lee",
      "000000087968",
      { retryDelayMs: 1 },
    ),
  );
  expect(requests).toBe(2);
  expect((await store.load(hash))?.bytes).toEqual(jpeg);
});

test("bounds redirect loops", async () => {
  let requests = 0;
  respond(async () => {
    requests++;
    return new Response(null, {
      status: 302,
      headers: { location: reference() },
    });
  });
  await expect(
    Effect.runPromise(
      preserveChesterfieldPhoto(reference(), DonorPhotoStore.memory(), gate),
    ),
  ).rejects.toThrow("four");
  expect(requests).toBe(4);
});

test("reuses an unchanged published photo across fresh runs and fetches a changed URL", async () => {
  let requests = 0;
  respond(async () => {
    requests++;
    return new Response(new Uint8Array(jpeg), {
      headers: { "content-type": "image/jpeg" },
    });
  });
  const store = DonorPhotoStore.memory();
  const first = await Effect.runPromise(
    preserveChesterfieldPhoto(reference(), store, gate),
  );
  const second = await Effect.runPromise(
    preserveChesterfieldPhoto(reference(), store, gate),
  );
  expect(second).toBe(first);
  expect(requests).toBe(1);
  await Effect.runPromise(
    preserveChesterfieldPhoto(reference("2026-11-18T07:00:00Z"), store, gate),
  );
  expect(requests).toBe(2);
});
