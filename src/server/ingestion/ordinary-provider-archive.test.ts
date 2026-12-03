import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderArchiveBytes,
  ordinaryProviderDigest as hash,
  ordinaryProviderDirectory,
  type OrdinaryProviderArchive,
} from "./ordinary-provider-archive";

test("Denton custody requires a literal slash 301 and preserves its empty body", () => {
  const runId = "10000000-0000-4000-8000-000000000001";
  const origin = "https://dentonauto.com";
  const target = origin + "/used-parts/ACURA/MDX";
  const next = target + "/";
  const run = {
    source: "denton",
    runId,
    origin,
    pages: 2,
    startCursor: "before",
    terminalCursor: "after",
  };
  const archive: OrdinaryProviderArchive = {
    version: 1,
    encoding: "parser-input-utf8",
    source: run.source,
    step: { runId, stepId: "document-chunk", attempt: 1 },
    checkpoint: {
      pagesBefore: 0,
      pagesAfter: 2,
      beforeSha256: hash(run.startCursor),
      afterSha256: hash(run.terminalCursor),
      snapshotSha256: hash("snapshot"),
    },
    attempts: [
      {
        target,
        method: "GET",
        requestSha256: hash(""),
        sentAt: 1,
        receivedAt: 2,
        finishedAt: 3,
        status: 301,
        redirectTarget: next,
        document: { text: "", bytes: 0, sha256: hash("") },
      },
      {
        target: next,
        method: "GET",
        requestSha256: hash(""),
        sentAt: 1603,
        receivedAt: 1604,
        finishedAt: 1605,
        status: 200,
        document: { text: "original", bytes: 8, sha256: hash("original") },
      },
    ],
  };
  const seal = (value: OrdinaryProviderArchive) => {
    const raw = ordinaryProviderArchiveBytes(value);
    const pathname =
      ordinaryProviderDirectory(value.source, runId, 0, run.pages) +
      hash(raw) +
      "-10000000-0000-4000-8000-000000000002.json.gz";
    return { pathname, compressed: gzipSync(raw) };
  };

  expect(
    compileOrdinaryProviderArchive(run, [seal(archive)]).documents,
  ).toEqual([
    { target, document: "" },
    { target: next, document: "original" },
  ]);

  const redirected = {
    ...archive,
    attempts: archive.attempts.map((attempt) =>
      attempt.status === 301
        ? { ...attempt, redirectTarget: next + "different" }
        : attempt,
    ),
  };
  expect(() => compileOrdinaryProviderArchive(run, [seal(redirected)])).toThrow(
    "invalid wire or body evidence",
  );
  expect(() =>
    compileOrdinaryProviderArchive({ ...run, source: "oem" }, [
      seal({ ...archive, source: "oem" }),
    ]),
  ).toThrow("invalid wire or body evidence");
});
