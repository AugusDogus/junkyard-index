import { gunzipSync } from "node:zlib";

const read = async (path: string) =>
  gunzipSync(
    await Bun.file(
      new URL(`./bigtruckpage-test-fixtures/${path}`, import.meta.url),
    ).arrayBuffer(),
  ).toString("utf8");

/** Native05 ownership profile and the byte-stable native15/16/17 census.
 * Capture manifest SHA256: 3df8cfabe3e2a4de35284444ddc16c4067affac035d29d79bf9cecece1135fb9.
 */
export const bigtruckpageFixture = async (page: number | "profile") =>
  read(page === "profile" ? "profile.html.gz" : `page-${page}.html.gz`);

/** Dec 9 2026 four-page census: 69 donors, new 8-hex donor ids beside legacy
 * 6-digit ids.
 */
export const bigtruckpageDec09Fixture = async (page: number) =>
  read(`2026-12-09/page-${page}.html.gz`);
