import { expect, test } from "bun:test";
import { Effect } from "effect";
import { fetchChazPage } from "./chaz-client";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { deferralForBodyStall } from "./provider-refusal-test-support";
import { CHAZ_MAKES, CHAZ_ORIGIN, CHAZ_ROOT } from "./chaz-yard-metadata";

// Chaz paired its request timer with its own 20 s body timer and a failing
// combined deadline, so a body that stalled after headers failed the attempt.
test("a Chaz page whose body stalls past 20 s defers with Chaz's cooldown", async () => {
  const { deferral, error } = await deferralForBodyStall(
    fetchChazPage(CHAZ_ROOT),
    "text/html",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("within 20 s (timed out)");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    delayMs: 5 * 60_000,
    doubling: true,
    limitMs: 45 * 60_000,
    retryAfterMs: 0,
  });
});

test("Chaz sends a same-origin Referer header for URG /parts/ pages and rejects foreign URLs", async () => {
  const original = globalThis.fetch;
  const referers: Array<string | null> = [];
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      referers.push(new Headers(init?.headers).get("referer"));
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    },
    { preconnect: original.preconnect },
  );
  try {
    const foreign = await Effect.runPromiseExit(
      fetchChazPage("https://foreign.example/parts/makes/"),
    );
    expect(foreign._tag).toBe("Failure");
    expect(referers).toEqual([]);

    const body = await Effect.runPromise(fetchChazPage(CHAZ_MAKES));
    expect(body).toContain("ok");
    expect(referers).toEqual([CHAZ_ORIGIN + "/"]);
  } finally {
    globalThis.fetch = original;
  }
});
