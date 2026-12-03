import { expect, test } from "bun:test";
import { tritownPagePath, tritownTarget } from "./tritown-target";
import { TRITOWN_ORIGIN as origin } from "./tritown-yard-metadata";

test("only the ordinary TriTown directory and canonical bounded AJAX pages belong to the crawl", () => {
  const target = origin + tritownPagePath(14, "aa11223344");
  expect(tritownTarget(origin + "/cars/")).toBe("directory");
  expect(tritownTarget(target)).toBe(14);
  expect(tritownTarget(origin + tritownPagePath(2000, "ff00112233"))).toBe(
    2000,
  );
  for (const invalid of [
    origin + "/cars/?",
    origin + "/vehicle/example/",
    target + "&page=14",
    target + "#photo",
    target.replace(origin, "https://example.org"),
    target.replace("14", "014"),
    target.replace("14", "0"),
    target.replace("14", "2001"),
    target.replace("aa11223344", ""),
    target.replace("sort=power_kw-asc", "sort=date-desc"),
    target.replace("nonce=", "other="),
  ])
    expect(tritownTarget(invalid)).toBeNull();
});
