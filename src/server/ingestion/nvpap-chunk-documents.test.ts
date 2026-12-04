import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { validateNvpapChunkDocuments } from "./nvpap-chunk-documents";
import { NVPAP_ORIGIN } from "./nvpap-yard-metadata";

const hash = (body: string) => createHash("sha256").update(body).digest("hex");
const contact = {
  target: NVPAP_ORIGIN + "/contact.html",
  method: "GET" as const,
  requestSha256: hash(""),
  status: 200,
  document: { text: "contact" },
};
const stock = (yard: string, year: number) => ({
  target: NVPAP_ORIGIN + "/wp-json/pt1/v1/vehicle-stock",
  method: "POST" as const,
  requestSha256: hash(
    "makes=0&models=0&years=" + year + "&beginDate=&store=" + yard,
  ),
  yard,
  status: 200,
  document: { text: "body" },
});

test("Nevada accounts for a shared contact read, retries and the transition between yards", () => {
  const last = stock("1074", 2100);
  const next = stock("1075", 0);
  const start = [contact, stock("1074", 0), stock("1074", 1886)];
  expect(() => validateNvpapChunkDocuments(start, 0, 2, false)).not.toThrow();
  expect(() =>
    validateNvpapChunkDocuments(
      [contact, { ...last, status: 503, document: null }, last, next],
      215,
      217,
      false,
    ),
  ).not.toThrow();
  expect(() =>
    validateNvpapChunkDocuments([contact, stock("1075", 2100)], 431, 432, true),
  ).not.toThrow();
  for (const attempts of [
    [last, next],
    [contact, { ...last, document: null }, next],
    [contact, { ...last, status: 206 }, next],
    [contact, { ...last, status: 403, document: null }, last, next],
    [
      contact,
      ...Array.from({ length: 3 }, () => ({
        ...last,
        status: 503,
        document: null,
      })),
      last,
      next,
    ],
    [contact, next, last],
    [contact, last, last],
    [contact, { ...last, yard: "1075" }, next],
    [contact, last, { ...next, requestSha256: last.requestSha256 }],
    [contact, { ...next, status: 503, document: null }, last, next],
    [contact, last, next, { ...next, status: 503, document: null }],
  ]) {
    expect(() =>
      validateNvpapChunkDocuments(attempts, 215, 217, false),
    ).toThrow();
  }
  expect(() => validateNvpapChunkDocuments(start, 0, 2, true)).toThrow();
});
