import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import {
  decemberBristolVercelSource,
  forwardBristolVercelSource,
} from "./bristol-vercel-ledger.ts";
import { probeBristolVercelAccess } from "./bristol-vercel-observation.ts";

test("the source and capability probe fail closed outside the trusted Vercel deployment", async () => {
  const provider = ConfigProvider.fromUnknown({ VERCEL: "0", VERCEL_ENV: "preview" });

  for (const task of [
    Effect.asVoid(decemberBristolVercelSource),
    Effect.asVoid(
      forwardBristolVercelSource(async () => {
        throw new Error("A preview must never read private Bristol delivery receipts");
      }),
    ),
    Effect.asVoid(probeBristolVercelAccess),
  ]) {
    expect(
      await Effect.runPromise(
        task.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider), Effect.isFailure),
      ),
    ).toBe(true);
  }
});
