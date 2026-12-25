import { describe, expect, test } from "bun:test";
import { checkYardRequestRateLimit } from "./yard-request-rate-limit";

describe("yard request rate limiting", () => {
  test("limits by the request IP", async () => {
    let limitedIdentifier: string | undefined;
    const allowed = await checkYardRequestRateLimit(
      new Headers({ "x-real-ip": "1.2.3.4" }),
      {
        limit: (identifier) => {
          limitedIdentifier = identifier;
          return Promise.resolve({ success: true });
        },
      },
    );

    expect(allowed).toBe(true);
    expect(limitedIdentifier).toBe("1.2.3.4");
  });
});
