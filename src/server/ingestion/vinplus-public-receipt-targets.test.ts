import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderArchiveBytes,
  ordinaryProviderDigest as hash,
  ordinaryProviderDirectory,
  type OrdinaryProviderArchive,
} from "./ordinary-provider-archive";
import {
  UWRENCH_ANALYTICS_URL,
  UWRENCH_SEARCH_URL,
} from "./uwrench-yard-metadata";
import { JOLIET_ANALYTICS_URL } from "./joliet-yard-metadata";
import { PICKERS_SITES } from "./pickers-yard-metadata";
import { vinplusPublicReceiptTarget } from "./vinplus-public-receipt-targets";

test("ordinary public VinPlus receipt matches only its provider's exact method and route", () => {
  const site = PICKERS_SITES["pickers-reno"];
  const table = site.origin + "/Home/Inventory";
  expect(vinplusPublicReceiptTarget("pickers", table, "POST")).toBe("page");
  expect(vinplusPublicReceiptTarget("pickers", table, "GET")).toBe("guard");
  expect(
    vinplusPublicReceiptTarget("uwrench", UWRENCH_ANALYTICS_URL, "GET"),
  ).toBe("guard");
  expect(
    vinplusPublicReceiptTarget("uwrench", JOLIET_ANALYTICS_URL, "GET"),
  ).toBeUndefined();
  expect(
    vinplusPublicReceiptTarget(
      "uwrench",
      UWRENCH_ANALYTICS_URL + "&private=true",
      "GET",
    ),
  ).toBeUndefined();
});

test("winning chain retains guard documents without charging another logical page", () => {
  const runId = "00000000-0000-4000-8000-000000000001";
  const run = {
    source: "uwrench",
    origin: "vinplus-public",
    runId,
    startCursor: "before",
    terminalCursor: "after",
    pages: 1,
  };
  const archive: OrdinaryProviderArchive = {
    version: 1,
    encoding: "parser-input-utf8",
    source: run.source,
    step: { runId, stepId: "fixture", attempt: 1 },
    checkpoint: {
      beforeSha256: hash(run.startCursor),
      afterSha256: hash(run.terminalCursor),
      pagesBefore: 0,
      pagesAfter: 1,
      snapshotSha256: hash("fixture"),
    },
    attempts: [UWRENCH_ANALYTICS_URL, UWRENCH_SEARCH_URL].map((target, i) => ({
      target,
      method: i === 0 ? "GET" : "POST",
      requestSha256: hash(i === 0 ? "" : "fixture"),
      sentAt: 100,
      receivedAt: 101,
      finishedAt: 102,
      status: 200,
      document: { text: "fixture", bytes: 7, sha256: hash("fixture") },
    })),
  };
  const bytes = ordinaryProviderArchiveBytes(archive);
  const pathname =
    ordinaryProviderDirectory(run.source, runId, 0, 1) +
    hash(bytes) +
    "-" +
    runId +
    ".json.gz";
  const result = compileOrdinaryProviderArchive(run, [
    { pathname, compressed: gzipSync(bytes) },
  ]);
  expect(result.documents.map(({ target }) => target)).toEqual([
    UWRENCH_ANALYTICS_URL,
    UWRENCH_SEARCH_URL,
  ]);
});
