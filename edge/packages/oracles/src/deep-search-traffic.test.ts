import { expect, test } from "bun:test";
import { Effect } from "effect";
import { DeepSearchTraffic } from "./deep-search-traffic.ts";

const day = "2026-01-02";
const timestamp = day + "T12:00:01Z";
const path = "/1/indexes/vehicles/query";

const pages = [0, 1, 2, 3].map((page) => {
  const filters = "make:Example";
  const requestBody = JSON.stringify({ page, hitsPerPage: 1000, params: "", filters });
  const signature = String(page);

  const entry = {
    timestamp,
    signature,
    method: "POST",
    status: "200",
    disposition: "replayable",
    pathname: path,
    requestBody,
  };

  const raw = {
    timestamp,
    sha1: signature,
    method: "POST",
    answer_code: "200",
    url: path,
    ip: "fixture-" + page,
    query_headers: "User-Agent: Mozilla/5.0",
    query_body: requestBody,
    query_params: new URLSearchParams({
      filters,
      page: String(page),
      hitsPerPage: "1000",
    }).toString(),
  };

  return { entry, raw };
});

const entries = pages.map((page) => page.entry);
const raws = pages.map((page) => page.raw);

const site = {
  timestamp,
  sha1: "site",
  method: "POST",
  answer_code: "200",
  url: "/1/indexes/*/queries?x-algolia-agent=instantsearch",
  ip: "fixture-site",
  query_headers: "Origin: https://junkyardindex.com\r\nUser-Agent: Mozilla/5.0",
  query_body: "{}",
};

const judge = (records: readonly (typeof DeepSearchTraffic.HeaderEntry.Type)[]) =>
  DeepSearchTraffic.judge(entries, records, day);

test("joins all four raw calls and reports only aggregate observations", async () => {
  expect(await Effect.runPromise(judge([...raws, site]))).toEqual({
    directPages: 4,
    distinctRecordedAddresses: 4,
    sameSiteBrowsers: 1,
    sdkBatchRequests: 1,
  });
});

test("refuses missing, duplicate and contradictory request or browser evidence", async () => {
  const raw = raws[0];
  expect(raw).toBeDefined();

  if (!raw) throw new Error("Fixture has no first page.");
  const tail = raws.slice(1);

  for (const first of [
    { ...raw, sha1: "foreign" },
    { ...raw, timestamp: day + "T12:00:02Z" },
    { ...raw, query_body: "{}" },
    { ...raw, url: "/1/indexes/other/query" },
    { ...raw, url: "https://other.invalid" + path },
    { ...raw, query_params: "page=0&hitsPerPage=1000&filters=other" },
    { ...raw, query_headers: raw.query_headers + "\nReferer: https://junkyardindex.com/search" },
    { ...raw, url: raw.url + "?x-algolia-agent=Lite" },
  ]) {
    expect(await Effect.runPromise(Effect.flip(judge([first, ...tail, site])))).toBeInstanceOf(
      Error,
    );
  }

  for (const records of [
    raws,
    [...raws, raw, site],
    [...tail, site],
    [...raws, { ...site, url: path }],
  ]) {
    expect(await Effect.runPromise(Effect.flip(judge(records)))).toBeInstanceOf(Error);
  }
});
