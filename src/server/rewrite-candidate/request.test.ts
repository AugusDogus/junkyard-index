import { expect, test } from "bun:test";
import { CandidateCommand, effectiveRequest, replayRequest } from "./request";
import { ready, sampleCommand, sampleHour, spec, vin } from "./fixtures";

test("reconstructs the candidate predicate and rejects an uncorroborated archive pointer", () => {
  const receipt = sampleHour(),
    cmd = sampleCommand(receipt);
  const body = () => Buffer.from(JSON.stringify(receipt));
  expect(replayRequest(body(), cmd, ready, "unsupported")).toMatchObject({
    spec,
    requestSha256: cmd.requestSha256,
  });
  for (const c of [
    { ...cmd, index: 1 },
    { ...cmd, logRow: 1 },
    { ...cmd, ordinal: 1 },
    { ...cmd, record: 1 },
    { ...cmd, buyerSha256: "0".repeat(64) },
    { ...cmd, requestSha256: "0".repeat(64) },
  ])
    expect(replayRequest(body(), c, ready, "unsupported")).toBeNull();
  expect(replayRequest(body(), cmd, ready - 1, "unsupported")).toBeNull();
  const log = receipt.logs.logs[0];
  if (!log) throw Error("Missing fixture log");
  log.responseBody = log.responseBody.replace(vin, "1HGCM82633A004353");
  expect(
    replayRequest(body(), sampleCommand(receipt), ready, "unsupported"),
  ).toBeNull();
  expect(
    CandidateCommand.safeParse({ ...cmd, query: "private arbitrary text" })
      .success,
  ).toBe(false);
});

test("resolves exact service conjunctions, grants and year bounds from the stored page", () => {
  const page = sampleHour().redis.bucket.records[0]?.submission.pages[0];
  if (!page) throw Error("Missing fixture page");
  const p = { ...page, mounted: undefined };
  expect(
    effectiveRequest(
      {
        ...p,
        request: {
          ...p.request,
          filters: 'make:"Audi"',
          numericFilters: ["year>=2005", "year>=2010"],
          facetFilters: ["yardTypes:self_service"],
        },
      },
      ["row52", "pyp"],
    ),
  ).toMatchObject({
    spec: { makes: ["Audi"], minimumYear: 2010, service: "self_service" },
    hidden: ["pyp", "row52"],
  });
  expect(
    effectiveRequest(
      {
        ...p,
        request: {
          ...p.request,
          facetFilters: [["yardTypes:self_service", "yardTypes:full_service"]],
        },
      },
      [],
    ),
  ).toBeNull();
  expect(
    effectiveRequest(
      {
        ...p,
        request: {
          ...p.request,
          facetFilters: ["yardTypes:self_service", "yardTypes:full_service"],
        },
      },
      [],
    ),
  ).toBeNull();
  expect(
    effectiveRequest({ ...p, effectiveHitsPerPage: 101 }, ["pyp"]),
  ).toBeNull();
  expect(
    effectiveRequest({ ...p, effectiveHitsPerPage: 0 }, [])?.spec.hitsPerPage,
  ).toBe(0);
});

test("replays the corroborated text-free first page on the newest replica", () => {
  const page = sampleHour().redis.bucket.records[0]?.submission.pages[0];
  if (!page) throw Error("Missing fixture page");
  const newest = {
    ...page,
    mounted: undefined,
    request: {
      ...page.request,
      query: "",
      indexName: "vehicles_newest" as const,
    },
  };
  expect(effectiveRequest(newest, ["pyp"])).toMatchObject({
    spec: { terms: [], sort: "newest", page: 0, hitsPerPage: 24 },
    hidden: ["pyp"],
    requestSha256:
      "e39a5d152647903c67db6589a8e7701920d4454fc3ee32768dd34b62175f9037",
    predicateSha256:
      "832559d9b180f3f09c82be7296b5da1087ceecabc949eeb8cdaf0b364e59ba84",
  });
  const primary = {
    ...newest,
    request: { ...newest.request, indexName: "vehicles" as const },
  };
  expect(effectiveRequest(primary, ["pyp"])).toMatchObject({
    requestSha256:
      "fff9eae6049fc68371db26ffe9dbbbe93219f927feadafa49dc02771b8ec6cd4",
    predicateSha256:
      "ea15c41d0e778b128243161965d8619e5eaea79a2abcdadc237421bd66b38292",
  });
  for (const unsupported of [
    { ...newest, request: { ...newest.request, query: "audi" } },
    {
      ...newest,
      request: { ...newest.request, indexName: "vehicles_oldest" as const },
    },
    { ...newest, effectivePage: 1 },
    { ...newest, effectiveHitsPerPage: 100 },
  ])
    expect(effectiveRequest(unsupported, [])).toBeNull();
});
