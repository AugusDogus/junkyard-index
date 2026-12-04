import { expect, test } from "bun:test";
import { validateGopullitChunkDocuments } from "./gopullit-chunk-documents";
import { gopullitPageUrl } from "./gopullit-pages";
const doc = (page: number, n: number) => ({
  target: gopullitPageUrl(page),
  document: { text: JSON.stringify(Array.from({ length: n }, () => ({}))) },
});
test("Go Pull-It preserves physical lookahead, partial and empty terminal pages", () => {
  expect(() =>
    validateGopullitChunkDocuments([doc(2, 10), doc(1, 10)], 0, 2, false),
  ).not.toThrow();
  expect(() =>
    validateGopullitChunkDocuments([doc(4, 0), doc(3, 5)], 2, 3, true),
  ).not.toThrow();
  expect(() =>
    validateGopullitChunkDocuments([doc(5, 0)], 4, 4, true),
  ).not.toThrow();
});
test("Go Pull-It rejects holes, duplicate pages, premature and missing terminal evidence", () => {
  for (const [docs, after] of [
    [[doc(4, 0)], 2],
    [[doc(3, 5), doc(3, 5)], 3],
    [[doc(3, 0), doc(4, 5)], 3],
    [[doc(3, 10)], 3],
    [[doc(3, 5)], 4],
  ] as const) {
    expect(() =>
      validateGopullitChunkDocuments(docs, 2, after, true),
    ).toThrow();
  }
  expect(() =>
    validateGopullitChunkDocuments([doc(3, 5)], 2, 3, false),
  ).toThrow();
});

test("a failed attempt must lead to a winning body for that page", () => {
  const failed = { target: gopullitPageUrl(1), document: null };
  expect(() =>
    validateGopullitChunkDocuments([failed, doc(1, 1)], 0, 1, true),
  ).not.toThrow();
  expect(() =>
    validateGopullitChunkDocuments(
      [doc(1, 1), { ...failed, target: gopullitPageUrl(2) }],
      0,
      1,
      true,
    ),
  ).toThrow("without a winning response");
});
