import { expect, test } from "bun:test";
import {
  emptyGopullitPage,
  gopullitPageNumber,
  gopullitPageUrl,
} from "./gopullit-pages";

test("Go Pull-It archives only canonical public inventory pages", () => {
  const page = gopullitPageUrl(1);
  expect(gopullitPageNumber(page)).toBe(1);
  expect(gopullitPageNumber(gopullitPageUrl(5000))).toBe(5000);
  for (const url of [
    page + "#x",
    page + "&x=y",
    page.replace("=1", "=01"),
    gopullitPageUrl(5001),
    page.replace("gopullit.com", "other.example"),
    page.replace("/inventory?", "/inventory/?"),
  ])
    expect(gopullitPageNumber(url)).toBeNull();
});

test("empty response arrays are physical reads without a logical inventory page", () => {
  expect(emptyGopullitPage(" \r\n[ \t] ")).toBe(true);
  expect(emptyGopullitPage('[{"title":"[]"}]')).toBe(false);
});
