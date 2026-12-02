import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { fetchScottsPage } from "./scotts-client";
import { SCOTTS_ROOT } from "./scotts-yard-metadata";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  deferralForRefusal,
  deferralForTimeout,
  SHARED_REFUSALS,
} from "./provider-refusal-test-support";
import { SHARED_LANE_DEFERRAL_COOLDOWN } from "./shared-provider-host";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

// HTTP 429 defers instead (see the shared refusal tests below).
test("Scotts refuses denial, redirect, partial body and invalid UTF-8 without retry", async () => {
  const responses = [
    new Response("denied", { status: 403 }),
    new Response("moved", {
      status: 302,
      headers: { location: "https://example.com" },
    }),
    new Response("partial", {
      headers: { "content-type": "text/html", "content-range": "bytes0-7/99" },
    }),
    new Response("short", {
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response(new Uint8Array([255]), {
      headers: { "content-type": "text/html" },
    }),
  ];
  for (const response of responses) {
    let requests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        return response;
      },
      { preconnect: original.preconnect },
    );
    await expect(
      Effect.runPromise(fetchScottsPage(SCOTTS_ROOT)),
    ).rejects.toThrow("prior inventory is preserved");
    expect(requests).toBe(1);
  }
});

test("Scotts never fetches held arrivals, hidden APIs, donor leaves, images or foreign controls", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("unexpected");
    },
    { preconnect: original.preconnect },
  );
  for (const url of [
    SCOTTS_ROOT + "latest-arrivals/",
    SCOTTS_ROOT + "inventory/",
    SCOTTS_ROOT + "wp-admin/admin-ajax.php",
    SCOTTS_ROOT + "used-parts/ACURA/CL/200165/1997",
    SCOTTS_ROOT + "used-parts/ACURA?all=1",
    "https://example.com/used-parts/ACURA",
  ])
    await expect(Effect.runPromise(fetchScottsPage(url))).rejects.toThrow(
      "outside the finite",
    );
  expect(requests).toBe(0);
});

test("Scotts interruption aborts transport and releases a stalled response reader", async () => {
  let announce = () => {};
  const fetched = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let cancelled = false;
  let signal: AbortSignal | null = null;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? null;
      announce();
      return new Response(stream, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  const fiber = Effect.runFork(fetchScottsPage(SCOTTS_ROOT));
  await fetched;
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(signal).toMatchObject({ aborted: true });
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});

// Dec 1: the URG AWS lane Scott's shares answered 503 from 07:33 to about
// 11:40 and Scott's failed its attempts. HTTP 429, a 5xx and a 20 s timeout now
// defer the chunk through the shared client with the shared-lane cooldown.
test.each(SHARED_REFUSALS)(
  "Scotts $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      fetchScottsPage(SCOTTS_ROOT),
      refusal,
    );
    expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
    if (!(deferral instanceof ProviderRefusedDeferred)) return;
    expect(deferral.failure).toBeInstanceOf(ProviderFailure);
    expect(deferral.failure.fault).toEqual(refusal.fault);
    expect(ProviderChunkClock.cooldownOf(deferral)).toEqual({
      ...SHARED_LANE_DEFERRAL_COOLDOWN,
      retryAfterMs: refusal.fault.retryAfterMs ?? 0,
    });
    expect(requests).toBe(1);
    expect(released).toBe(true);
  },
);

test("a Scotts page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    fetchScottsPage(SCOTTS_ROOT),
    20_000,
  );
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    ...SHARED_LANE_DEFERRAL_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(requests).toBe(1);
  expect(aborted).toBe(true);
});
