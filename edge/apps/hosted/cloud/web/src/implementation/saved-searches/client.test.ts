import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { decodeSavedSearchChangeResponse } from "./client.ts";

async function decode(response: Response) {
  return Effect.runPromise(Effect.result(decodeSavedSearchChangeResponse(response)));
}

describe("decodeSavedSearchChangeResponse", () => {
  test("returns the saved search id for a valid 200 JSON response", async () => {
    const result = await decode(
      new Response(JSON.stringify({ id: "saved-123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    expect(result).toEqual(Result.succeed("saved-123"));
  });

  test("marks a 200 with an unreadable or unexpected body as unconfirmed", async () => {
    const unreadable = await decode(
      new Response("{truncated", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    expect(Result.isFailure(unreadable)).toBe(true);

    if (Result.isFailure(unreadable)) {
      expect(unreadable.failure.kind).toBe("unconfirmed");
      expect(unreadable.failure.status).toBe(200);
    }

    const missingId = await decode(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    expect(Result.isFailure(missingId)).toBe(true);

    if (Result.isFailure(missingId)) {
      expect(missingId.failure.kind).toBe("unconfirmed");
      expect(missingId.failure.status).toBe(200);
    }
  });

  test("marks 504 HTML, edge 5xx, empty 503, and non-JSON 4xx responses as unconfirmed", async () => {
    const unconfirmedResponses = [
      new Response("<html><body>504 Gateway Time-out</body></html>", {
        status: 504,
        headers: { "content-type": "text/html" },
      }),
      new Response(JSON.stringify({ message: "Gateway timeout" }), {
        status: 504,
        headers: { "content-type": "application/json" },
      }),
      new Response("<html><body>500 Internal Server Error</body></html>", {
        status: 500,
        headers: { "content-type": "text/html" },
      }),
      new Response(JSON.stringify({ message: "Edge timeout" }), {
        status: 524,
        headers: { "content-type": "application/json" },
      }),
      new Response(null, { status: 503 }),
      new Response("<html><body>Blocked by WAF</body></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
      new Response(JSON.stringify({ error: "unexpected shape" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    ];

    for (const response of unconfirmedResponses) {
      const result = await decode(response);
      expect(Result.isFailure(result)).toBe(true);

      if (Result.isFailure(result)) {
        expect(result.failure.kind).toBe("unconfirmed");
      }
    }
  });

  test("marks readable JSON refusals from our server as refused", async () => {
    for (const [status, message] of [
      [400, "Add a car first, so we know what to alert you about."],
      [401, "Sign in to access your saved searches."],
      [403, "Email and Discord alerts are included in the Full plan."],
      [503, "Subscription status could not be verified. No changes were made. Please try again."],
    ] as const) {
      const result = await decode(
        new Response(JSON.stringify({ message }), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );

      expect(result).toEqual(Result.fail({ kind: "refused", status, message }));
    }
  });
});
