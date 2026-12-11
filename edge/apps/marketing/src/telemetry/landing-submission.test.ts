import { expect, test } from "bun:test";
import { holdLandingSubmission, takeLandingSubmission } from "./landing-submission.ts";

test("the destination consumes one fresh anonymous landing event and drops stale or corrupted tab data", () => {
  const stored = new Map<string, string>();

  const storage = () => ({
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
    getItem: (key: string) => stored.get(key) ?? null,
    removeItem: (key: string) => {
      stored.delete(key);
    },
  });

  const receipt = {
    event: "landing_search_submitted",
    properties: { query_length: 13, source_page: "home", submit_source: "typed" },
    documentId: crypto.randomUUID(),
    at: 1000,
  } as const;

  expect(holdLandingSubmission("fixture", receipt, storage)).toBe(true);
  expect(takeLandingSubmission("unrelated", 1005, storage)).toBeUndefined();
  expect(takeLandingSubmission("fixture", 1005, storage)).toEqual(receipt);
  expect(takeLandingSubmission("fixture", 1006, storage)).toBeUndefined();
  holdLandingSubmission("fixture", receipt, storage);
  expect(takeLandingSubmission("fixture", 31001, storage)).toBeUndefined();
  holdLandingSubmission("fixture", receipt, storage);

  for (const key of stored.keys())
    stored.set(key, JSON.stringify({ ...receipt, query: "private-marker" }));
  expect(takeLandingSubmission("fixture", 1010, storage)).toBeUndefined();
  expect(stored.size).toBe(0);
});
