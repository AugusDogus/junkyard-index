import { expect, test } from "bun:test";
import { validateTritownChunkDocuments } from "./tritown-chunk-documents";
import { tritownPagePath } from "./tritown-target";
import { tritownTestContext } from "./tritown-test-fixtures";
import { TRITOWN_ORIGIN } from "./tritown-yard-metadata";

test("each resumed chunk proves its own directory and consecutive accepted pages", () => {
  const directory = {
    target: TRITOWN_ORIGIN + "/cars/",
    document: { text: tritownTestContext },
  };
  const page = (number: number, nonce = "6a9d8ed595") => ({
    target: TRITOWN_ORIGIN + tritownPagePath(number, nonce),
    document: { text: "catalog" },
  });
  expect(() =>
    validateTritownChunkDocuments([directory, page(17), page(18)], 16, 18),
  ).not.toThrow();
  for (const invalid of [
    [page(17), page(18)],
    [directory, directory, page(17), page(18)],
    [directory, page(18), page(17)],
    [directory, page(17), page(17)],
    [directory, page(17), page(18, "0123456789")],
    [directory, page(17)],
  ])
    expect(() => validateTritownChunkDocuments(invalid, 16, 18)).toThrow();
});
