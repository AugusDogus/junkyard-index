import { expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import {
  ingestionValidation,
  isValidationRejection,
  transientRejection,
  validationRejection,
  validationRejectionKind,
} from "./ingestion-validation";
import { AutorecyclerProviderError } from "./errors";

test("a thrown guard remains a deterministic rejection through provider and Effect wrappers", async () => {
  const failure = await Effect.runPromise(
    ingestionValidation({
      try: () => {
        throw new Error("inventory floor");
      },
      catch: (cause) => new AutorecyclerProviderError({ from: 0, cause }),
    }),
  ).catch((error: unknown) => error);
  expect(isValidationRejection(failure)).toBe(true);
  expect(isValidationRejection(new Error("outer", { cause: failure }))).toBe(
    true,
  );
});

test("HTTP/body and Redis errors remain transient even when their text mentions validation", async () => {
  const failure = await Effect.runPromise(
    Effect.fail(new Error("request/body closing validation HTTP 503")),
  ).catch((error: unknown) => error);
  expect(isValidationRejection(failure)).toBe(false);
  const error = { tag: "ProviderError", message: "closing drift" };
  expect(validationRejection(error)).toBe(error);
  expect(isValidationRejection(error)).toBe(true);
});

test("a transient rejection stays transient through deterministic provider and Effect wrappers", async () => {
  const drift = transientRejection(new Error("closing census drifted"));
  const failure = await Effect.runPromise(
    ingestionValidation({
      try: () => {
        throw drift;
      },
      catch: (cause) => new AutorecyclerProviderError({ from: 0, cause }),
    }),
  ).catch((error: unknown) => error);
  expect(validationRejectionKind(failure)).toBe("transient");
  expect(validationRejectionKind(new Error("outer", { cause: failure }))).toBe(
    "transient",
  );
  // The provider wrapper can return the marked error itself; a later
  // deterministic mark does not downgrade it.
  const rateLimited = await Effect.runPromise(
    ingestionValidation({
      try: () => {
        throw drift;
      },
      catch: (cause) => cause,
    }),
  ).catch((error: unknown) => error);
  expect(validationRejectionKind(rateLimited)).toBe("transient");
  expect(validationRejectionKind(new Error("HTTP 503"))).toBeNull();
});

test("HTTP response guards remain transient rather than suppressing the day's retries", async () => {
  const { fetchProviderResponse } = await import("./provider-http-client");
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("temporarily unavailable", { status: 503 }),
  );
  try {
    const failure = await Effect.runPromise(
      fetchProviderResponse({
        url: "https://offline.example/",
        context: "offline",
        retry: { retryLimit: 0 },
        onResponse: (response) => {
          if (response.status !== 200)
            throw new Error("Expected complete HTTP 200");
        },
      }),
    ).catch((error: unknown) => error);
    expect(isValidationRejection(failure)).toBe(false);
  } finally {
    mock.mockRestore();
  }
});
