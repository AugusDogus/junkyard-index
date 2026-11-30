import { expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { Contact, fieldMessage, YardRequest } from "./input.ts";

test("reports the first rejected field without including submitted values", () => {
  const cases = [
    [Contact, { name: "", email: "invalid", message: "short" }, "Name is required"],
    [
      Contact,
      { name: "Buyer", email: "invalid", message: "message body" },
      "Invalid email address",
    ],
    [
      Contact,
      { name: "Buyer", email: "fixture@example.invalid", message: "short" },
      "Message must be at least 10 characters",
    ],
    [YardRequest, { yardName: "Yard", website: "localhost/path" }, "Website must be a valid URL"],
  ] as const;

  for (const [schema, input, message] of cases) {
    const result = Schema.decodeUnknownResult(schema)(input);
    expect(Result.isFailure(result) && fieldMessage(result.failure)).toBe(message);
  }
});
