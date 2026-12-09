import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest as hash,
  ordinaryProviderDirectory,
} from "./ordinary-provider-archive";
import { ordinaryProviderTargetAllowed } from "./ordinary-provider-target";
import {
  PARTSGALORE_INVENTORY_URL,
  PARTSGALORE_YARD,
} from "./partsgalore-yard-metadata";

const origin = new URL(PARTSGALORE_INVENTORY_URL).origin;
const step = {
  runId: "00000000-0000-4000-8000-000000000001",
  stepId: "fixture",
  attempt: 1,
};
const text = "<html>Detroit</html>";

function compile(source: string, target: string, yard?: string) {
  const raw = JSON.stringify({
    version: 1,
    encoding: "parser-input-utf8",
    source,
    step,
    checkpoint: {
      beforeSha256: hash("0"),
      afterSha256: hash("1"),
      pagesBefore: 0,
      pagesAfter: 1,
      snapshotSha256: hash("fixture"),
    },
    attempts: [
      {
        target,
        yard,
        method: "GET",
        requestSha256: hash(""),
        sentAt: 1,
        receivedAt: 2,
        finishedAt: 3,
        status: 200,
        document: { text, bytes: Buffer.byteLength(text), sha256: hash(text) },
      },
    ],
  });
  const pathname =
    ordinaryProviderDirectory(source, step.runId, 0, 1) +
    `${hash(raw)}-${step.runId}.json.gz`;
  return compileOrdinaryProviderArchive(
    {
      source,
      origin: new URL(target).origin,
      runId: step.runId,
      startCursor: "0",
      terminalCursor: "1",
      pages: 1,
    },
    [{ pathname, compressed: gzipSync(raw) }],
  ).documents;
}

test("replays Detroit catalog receipts with and without the recorded yard", () => {
  const target = PARTSGALORE_INVENTORY_URL;
  expect(compile("partsgalore", target)).toEqual([{ target, document: text }]);
  expect(compile("partsgalore", target, PARTSGALORE_YARD.code)).toEqual([
    { target, document: text, yard: PARTSGALORE_YARD.code },
  ]);
});

test("binds the Detroit label to Parts Galore and its ordinary catalog GET", () => {
  const yard = PARTSGALORE_YARD.code;
  const allowed = (url: string, method: "GET" | "POST", hasBody: boolean) =>
    ordinaryProviderTargetAllowed(
      "partsgalore",
      origin,
      url,
      method,
      hasBody,
      yard,
    );
  expect(() =>
    compile("army", "https://armysauto.com/self-service-inventory/", yard),
  ).toThrow(/invalid wire or body evidence/);
  expect(() =>
    compile("partsgalore", PARTSGALORE_INVENTORY_URL, "lima"),
  ).toThrow(/invalid wire or body evidence/);
  expect(allowed(origin + "/", "GET", false)).toBe(false);
  expect(allowed(PARTSGALORE_INVENTORY_URL, "POST", false)).toBe(false);
  expect(allowed(PARTSGALORE_INVENTORY_URL, "GET", true)).toBe(false);
});
