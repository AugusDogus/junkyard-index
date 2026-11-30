import { describe, expect, test } from "bun:test";
import { ReturnTo } from "./return-to";

describe("ReturnTo", () => {
  for (const input of [
    "https://evil",
    "//evil",
    "/\\evil",
    "%2F%2Fevil",
    "%2f%2fevil",
    "javascript:",
    "search?q=saab",
    "/\n/evil",
    "/a/..//evil",
    "/a/%2e%2e//evil",
    "/search?q=a\\b",
    "/search?q=Saab 900",
    "/search\t",
    "/search\u007f",
    "%E0%A4%A",
    "",
    null,
    undefined,
    42,
    { toString: () => "/search?q=saab" },
  ]) {
    test(`rejects unsafe destination ${JSON.stringify(input)}`, () => {
      const path: string = ReturnTo.parse(input);
      expect(path).toBe("/search");
    });
  }
  for (const [input, expected] of [
    ["/", "/"],
    ["/search?q=Saab%20900&saveSearch=1", "/search?q=Saab%20900&saveSearch=1"],
    [
      "%2Fsearch%3Fq%3DSaab%2520900%26saveSearch%3D1",
      "/search?q=Saab%20900&saveSearch=1",
    ],
    ["/settings/billing?from=menu#plan", "/settings/billing?from=menu#plan"],
    ["/junkyards/./texas/../ohio", "/junkyards/ohio"],
    ["/search?q=Citroën", "/search?q=Citro%C3%ABn"],
  ] as const) {
    test(`preserves same-site destination ${input}`, () => {
      const path: string = ReturnTo.parse(input);
      expect(path).toBe(expected);
    });
  }

  test("reads the destination from a query string", () => {
    const destination: string = ReturnTo.fromSearch(
      "?returnTo=%2Fsearch%3Fq%3DSaab",
    );
    expect(destination).toBe("/search?q=Saab");
    const missing: string = ReturnTo.fromSearch("?q=Saab");
    expect(missing).toBe("/search");
  });

  test("sends signed-in visitors away from auth pages only", () => {
    const fromAuth: string = ReturnTo.forSignedIn(
      ReturnTo.parse("/auth/sign-up"),
    );
    expect(fromAuth).toBe("/search");
    const fromSettings: string = ReturnTo.forSignedIn(
      ReturnTo.parse("/settings/billing"),
    );
    expect(fromSettings).toBe("/settings/billing");
  });

  test("ships no validation library to the browser", async () => {
    // The header's Sign in link parses a ReturnTo on every page, so whatever
    // this module imports loads with every page.
    const build = await Bun.build({
      entrypoints: [new URL("./return-to.ts", import.meta.url).pathname],
      target: "browser",
      external: ["zod"],
    });
    const output = build.outputs[0];
    if (!build.success || !output) throw new Error(build.logs.join("\n"));
    expect(await output.text()).not.toMatch(/from\s*["']zod["']/);
  });
});
