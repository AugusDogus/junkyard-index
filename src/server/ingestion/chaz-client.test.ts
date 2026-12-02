import { expect, test } from "bun:test";
import { fetchChazPage } from "./chaz-client";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { deferralForBodyStall } from "./provider-refusal-test-support";
import { CHAZ_ROOT } from "./chaz-yard-metadata";

// Chaz paired its request timer with its own 20 s body timer and a failing
// combined deadline, so a body that stalled after headers failed the attempt.
test("a Chaz page whose body stalls past 20 s defers with Chaz's cooldown", async () => {
  const { deferral, error } = await deferralForBodyStall(
    fetchChazPage(CHAZ_ROOT),
    "text/html",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    delayMs: 5 * 60_000,
    doubling: true,
    limitMs: 45 * 60_000,
    retryAfterMs: 0,
  });
}, 30_000);
