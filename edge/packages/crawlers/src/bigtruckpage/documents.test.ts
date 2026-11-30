import { test, expect } from "bun:test";
import { Effect } from "effect";
import { readCatalogPage } from "./catalog.ts";
import { readSellerProfile } from "./profile.ts";

test("requires the seller's complete business profile and catalog destination", async () => {
  const err = await Effect.runPromise(
    readSellerProfile("<html><main><h1>Misiuk Motors LLC</h1></main></html>").pipe(Effect.flip),
  );

  expect(err.message).toContain("seller physical identity");
});

test("an unrelated truck catalog cannot publish the trusted seller's stock", async () => {
  const err = await Effect.runPromise(
    readCatalogPage("<html><main><h1>Retail trucks</h1></main></html>", 1).pipe(Effect.flip),
  );

  expect(err.message).toContain("seller or donor inventory scope");
});
