import { expect, test } from "bun:test";
import { readJimsimportPage } from "./jimsimport-client";
import { JIMSIMPORT_OWNER } from "./jimsimport-yard-metadata";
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

// Jim's Import shares the URG AWS balancer that answered 503 on Dec 1, and
// its pages time out at 20 s. HTTP 429, a 5xx and a timeout defer the chunk
// through the shared client with the shared-lane cooldown.
test.each(SHARED_REFUSALS)(
  "Jim's Import $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      readJimsimportPage(JIMSIMPORT_OWNER),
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

test("a Jim's Import page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    readJimsimportPage(JIMSIMPORT_OWNER),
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
