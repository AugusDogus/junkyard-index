import { expect, test } from "bun:test";
import { VINPLUS_TENANTS } from "./vinplus-configuration";
import { SourceValidationPolicy } from "./source-validation";

test("VinPlus minimum inventory is the sum of its tenant floors", () => {
  expect(SourceValidationPolicy.minimumUniqueInventory.vinplus).toBe(
    VINPLUS_TENANTS.reduce((sum, tenant) => sum + tenant.minimum, 0),
  );
});
