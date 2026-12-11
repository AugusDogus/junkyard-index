import { Config, Effect, Option } from "effect";
import { compareIds, invalid, type Catalog } from "./polar-reconcile-receipt.ts";

export const configuredCatalog = Effect.gen(function* () {
  const legacy = yield* Config.option(Config.NonEmptyString("POLAR_PRODUCT_ID"));

  const entries: Array<(typeof Catalog.Type)[number]> = [
    { productId: yield* Config.NonEmptyString("POLAR_LITE_PRODUCT_ID"), tier: "lite" },
    { productId: yield* Config.NonEmptyString("POLAR_LITE_ANNUAL_PRODUCT_ID"), tier: "lite" },
    { productId: yield* Config.NonEmptyString("POLAR_FULL_PRODUCT_ID"), tier: "full" },
    { productId: yield* Config.NonEmptyString("POLAR_FULL_ANNUAL_PRODUCT_ID"), tier: "full" },
  ];

  if (Option.isSome(legacy)) entries.push({ productId: legacy.value, tier: "full" });

  return entries.sort((a, b) => compareIds(a.productId, b.productId));
});

export const verifyConfiguredCatalog = Effect.fnUntraced(function* (catalog: typeof Catalog.Type) {
  const configured = yield* configuredCatalog;

  if (JSON.stringify(configured) !== JSON.stringify(catalog))
    return yield* invalid("The receipt catalog differs from the configured Polar products.");
});
