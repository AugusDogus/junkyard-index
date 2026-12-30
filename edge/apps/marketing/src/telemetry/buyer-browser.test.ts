import { describe, expect, test } from "bun:test";
import { buildPostHogInitOptions, resolvePostHogPersistence } from "./buyer-browser.ts";

describe("resolvePostHogPersistence", () => {
  test("uses sessionStorage when tab storage is writable", () => {
    const entries = new Map<string, string>();

    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        entries.set(key, value);
      },
      removeItem: (key: string) => {
        entries.delete(key);
      },
    };

    expect(resolvePostHogPersistence(storage)).toBe("sessionStorage");
    expect(entries.size).toBe(0);
  });

  test("falls back to memory instead of cookies when sessionStorage is unavailable or throws", () => {
    expect(resolvePostHogPersistence(null)).toBe("memory");
    expect(resolvePostHogPersistence(undefined)).toBe("memory");

    const blocked = {
      getItem: () => null,
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => undefined,
    };

    expect(resolvePostHogPersistence(blocked)).toBe("memory");
  });
});

describe("buildPostHogInitOptions", () => {
  test("preserves no-cookie privacy settings while stitching recordings per tab", () => {
    const options = buildPostHogInitOptions(
      "https://us.i.posthog.com",
      "11111111-1111-4111-8111-111111111111",
      "sessionStorage",
    );

    expect(options.persistence).toBe("sessionStorage");
    expect(options.person_profiles).toBe("identified_only");
    expect(options.bootstrap).toEqual({
      distinctID: "11111111-1111-4111-8111-111111111111",
    });
    expect(options.respect_dnt).toBe(true);
    expect(options.session_recording).toEqual({
      maskAllInputs: true,
      maskTextSelector: "[data-ph-mask]",
    });
  });
});
