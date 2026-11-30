import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readBristolObservation } from "./bristol-observation";
import { ALSHNED_CONTACT } from "./alshned-parser";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const run = { day: "2026-11-30", runId: randomUUID() };
const budget = {
  origin: "https://collector.example.invalid",
  key: "local-fixture",
};
const bytes = Buffer.from("\ufeff<html>Å</html>");
const expected = () =>
  new Headers({
    "content-type": "text/html; charset=utf-8",
    "content-length": String(bytes.length),
    "x-bristol-day": run.day,
    "x-bristol-run": run.runId,
    "x-bristol-ordinal": "12",
    "x-bristol-url": ALSHNED_CONTACT,
    "x-bristol-attempt": randomUUID(),
    "x-bristol-sha256": createHash("sha256").update(bytes).digest("hex"),
  });
const read = (signal = new AbortController().signal) =>
  readBristolObservation(budget, run, 12, ALSHNED_CONTACT, signal);
function mock(respond: () => Response) {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(url).toBe(budget.origin + "/v1/vercel/bristol/document");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(JSON.parse(String(init?.body))).toEqual({
        ...run,
        ordinal: 12,
        url: ALSHNED_CONTACT,
      });
      requests++;
      return respond();
    },
    { preconnect: original.preconnect },
  );
  return () => requests;
}

test("verifies the pre-decoding bytes, including UTF-8 BOM, then returns the legacy decoded text", async () => {
  const count = mock(() => new Response(bytes, { headers: expected() }));
  expect(await read()).toBe("<html>Å</html>");
  expect(count()).toBe(1);
});

test("rejects wrong identity, byte length, MIME, truncated content and digest before accepting a page", async () => {
  for (const [header, wrong] of Object.entries({
    "x-bristol-day": "2026-11-29",
    "x-bristol-run": randomUUID(),
    "x-bristol-ordinal": "13",
    "x-bristol-url": ALSHNED_CONTACT + "/other",
    "x-bristol-attempt": "unknown",
    "x-bristol-sha256": "0".repeat(64),
    "content-type": "text/plain",
    "content-range": "bytes 0-8/32",
    "content-length": String(bytes.length - 1),
  })) {
    const headers = expected();
    headers.set(header, wrong);
    const count = mock(() => new Response(bytes, { headers }));
    await expect(read()).rejects.toThrow("Bristol observation");
    expect(count()).toBe(1);
  }
  const count = mock(
    () => new Response(bytes.subarray(1), { headers: expected() }),
  );
  await expect(read()).rejects.toThrow("byte count or digest differs");
  expect(count()).toBe(1);
});

test("retries the same pending ordinal and refuses an uncertain disposition", async () => {
  let pending = true;
  const count = mock(() => {
    if (pending) {
      pending = false;
      return new Response(null, { status: 202 });
    }
    return new Response(bytes, { headers: expected() });
  });
  expect(await read()).toBe("<html>Å</html>");
  expect(count()).toBe(2);
  for (const status of [409, 503]) {
    const only = mock(() => new Response(null, { status }));
    await expect(read()).rejects.toThrow("HTTP " + status);
    expect(only()).toBe(1);
  }
});

test("interruption releases a stalled receipt body without another demand", async () => {
  let cancelled = false;
  const controller = new AbortController();
  const count = mock(
    () =>
      new Response(
        new ReadableStream({
          pull() {
            controller.abort(new Error("interrupted"));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: expected() },
      ),
  );
  await expect(read(controller.signal)).rejects.toThrow("interrupted");
  expect(count()).toBe(1);
  expect(cancelled).toBe(true);
});
