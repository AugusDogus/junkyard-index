import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { readPausedFlags } from "./source-pause-flags.ts";

const on = { type: "variant", variantId: "on" };
const off = { type: "variant", variantId: "off" };

const flag = {
  slug: "ingestion-source-upullrparts",
  kind: "boolean",
  state: "active",
  variants: [
    { id: "on", value: true },
    { id: "off", value: false },
  ],
  environments: {
    production: {
      active: false,
      reuse: { active: false },
      rules: [],
      fallthrough: off,
      pausedOutcome: on,
    },
  },
};

test("reads the effective production variant for both active and inactive flags", async () => {
  const active = {
    ...flag,
    environments: { production: { ...flag.environments.production, active: true } },
  };

  expect(await Effect.runPromise(readPausedFlags([flag, { slug: "search-alerts" }]))).toEqual([]);
  expect(await Effect.runPromise(readPausedFlags([active]))).toEqual(["upullrparts"]);
});

test("rejects ambiguous flag inputs", async () => {
  const production = flag.environments.production;

  for (const invalid of [
    [flag, flag],
    [{ ...flag, slug: "ingestion-source-unknown" }],
    [{ ...flag, variants: [] }],
    [{ ...flag, environments: { production: { ...production, rules: [{}] } } }],
    [{ ...flag, environments: { production: { ...production, reuse: { active: true } } } }],
  ]) {
    expect(Result.isFailure(await Effect.runPromise(Effect.result(readPausedFlags(invalid))))).toBe(
      true,
    );
  }
});
