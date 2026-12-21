import { describe, expect, test } from "bun:test";
import {
  createInitialSandbox,
  matchSimulatedBuyerAlerts,
  resolvePresetFromQuery,
  stepRowNumber,
} from "./sandbox-state.ts";

describe("Yard OS sandbox helpers", () => {
  test("resolves yard presets from query strings cleanly", () => {
    expect(resolvePresetFromQuery(undefined)).toBe("circus-auto-parts");
    expect(resolvePresetFromQuery("circus-auto-parts")).toBe("circus-auto-parts");
    expect(resolvePresetFromQuery("route-14-auto-parts")).toBe("route-14-auto-parts");
    expect(resolvePresetFromQuery("route14")).toBe("route-14-auto-parts");
    expect(resolvePresetFromQuery("custom")).toBe("custom-yard");
  });

  test("steps numeric and prefixed row numbers without going below 1", () => {
    expect(stepRowNumber("14", 1)).toBe("15");
    expect(stepRowNumber("14", -1)).toBe("13");
    expect(stepRowNumber("1", -1)).toBe("1");
    expect(stepRowNumber("A-9", 1)).toBe("A-10");
    expect(stepRowNumber("A-10", -1)).toBe("A-9");
  });

  test("seeds initial sandbox with realistic lot vehicles and matches local alerts", () => {
    const sandbox = createInitialSandbox("circus-auto-parts", 1_700_000_000_000);
    expect(sandbox.vehicles.length).toBeGreaterThanOrEqual(3);

    const first = sandbox.vehicles[0];
    expect(first).toBeDefined();

    if (first) {
      const alerts = matchSimulatedBuyerAlerts(first, "Circus Auto Parts");
      expect(alerts.length).toBe(2);
      expect(alerts.every((item) => item.matchedBuyers > 0)).toBe(true);
    }
  });
});
