import { expect, test } from "bun:test";
import { digest } from "./candidate-slot.ts";
import { readPrivateCorpusPage } from "./private-corpus-page.ts";

const serial = "DemoKey1979";

const hit = {
  objectID: serial,
  vin: serial,
  source: "row52" as const,
  locationCode: "yard-7",
  year: 1979,
};

const fingerprint = digest(JSON.stringify([serial, "row52", "yard-7", 1979]));
const page = (hits: unknown[]) => JSON.stringify({ nbHits: hits.length, hits });
const modern = { objectID: "1FTPW14506KD19655", source: "row52" as const };

test("private corpus matches the published identity of every nonstandard listing", () => {
  expect(readPrivateCorpusPage(page([modern, hit]), [fingerprint]).hits).toEqual([modern, hit]);

  for (const changed of [
    { ...hit, vin: serial.toUpperCase() },
    { ...hit, vin: serial.toUpperCase(), objectID: serial.toUpperCase() },
    { ...hit, source: "pullapart" },
    { ...hit, locationCode: "yard-8" },
    { ...hit, year: 1980 },
  ]) {
    expect(() => readPrivateCorpusPage(page([changed]), [fingerprint])).toThrow();
  }
});

test("rejects missing, repeated and unused private inventory evidence", () => {
  expect(() => readPrivateCorpusPage(page([hit]), [])).toThrow();
  expect(() => readPrivateCorpusPage(page([hit]), [fingerprint, fingerprint])).toThrow();
  expect(() => readPrivateCorpusPage(page([modern]), [fingerprint])).toThrow();
  expect(() => readPrivateCorpusPage(page([hit, hit]), [fingerprint])).toThrow();
});
