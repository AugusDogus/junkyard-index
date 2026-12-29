import { describe, expect, test } from "bun:test";
import {
  isYardSmartMissingText,
  normalizeYardSmartKnownColor,
  parseYardSmartSetDate,
  validateYardSmartPhotoUrl,
} from "./wp-yardsmart.ts";

describe("wp-yardsmart platform helpers", () => {
  test("normalizes known colors and rejects model names or unknown tokens", () => {
    expect(normalizeYardSmartKnownColor("DARK BLUE")).toBe("Dark Blue");
    expect(normalizeYardSmartKnownColor("Red / Black")).toBe("Red / Black");
    expect(normalizeYardSmartKnownColor("Civic")).toBeNull();
    expect(isYardSmartMissingText("N/A")).toBe(true);
    expect(isYardSmartMissingText("000")).toBe(true);
    expect(isYardSmartMissingText("Accord")).toBe(false);
  });

  test("parses YardSmart set dates and validates owned photo URLs", () => {
    expect(parseYardSmartSetDate("2026-12-28 14:30:00")).toBe("2026-12-28T00:00:00.000Z");
    expect(parseYardSmartSetDate("2026-02-30 00:00:00")).toBeNull();

    expect(
      validateYardSmartPhotoUrl(
        "https://upullandsave.com/yardsmart/595/12345/1.jpg",
        "https://upullandsave.com",
        "595",
        "12345",
      ),
    ).toBe("https://upullandsave.com/yardsmart/595/12345/1.jpg");

    expect(
      validateYardSmartPhotoUrl(
        "https://upullandsave.com/yardsmart/999/12345/1.jpg",
        "https://upullandsave.com",
        "595",
        "12345",
      ),
    ).toBeNull();
  });
});
