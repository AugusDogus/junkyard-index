import { expect, test } from "bun:test";
import {
  ACTIVE_INGESTION_SOURCES,
  RETIRED_INGESTION_SOURCES,
  isRetiredIngestionSource,
} from "./ingestion-source";

test.each(["brandywine"] as const)(
  "retires %s, whose feed stopped reflecting its yard",
  (source) => {
    expect(isRetiredIngestionSource(source)).toBe(true);
    expect(ACTIVE_INGESTION_SOURCES).not.toContain(source);
  },
);

test("keeps upullitne active for the unified YardConnect Pro engine", () => {
  expect(isRetiredIngestionSource("upullitne")).toBe(false);
  expect(ACTIVE_INGESTION_SOURCES).toContain("upullitne");
});

// Reconciliation deletes a retired source's vehicles, so retiring one must be
// a deliberate edit here too.
test("only the reviewed sources are retired", () => {
  expect(RETIRED_INGESTION_SOURCES).toEqual(["brandywine"]);
});
