import { expect, test } from "bun:test";
import {
  autoRecyclerDigest,
  openAutoRecyclerArchive,
  autoRecyclerResponseBody,
} from "./archive.ts";
import { autoRecyclerReader, type AutoRecyclerAcquisition } from "./native.ts";
import { autoRecyclerDestination } from "./request.ts";

const runId = "0f3b4495-7b30-4c15-8618-b6a1bf99e629";
const asOf = Date.UTC(2026, 10, 15, 12);
const day = "2026-11-15";

const raws = new Map([
  ["ario/bootstrap", '<script src="/assets/index-public.js">'],
  ["ario/bundle", '"sb_publishable_fixture"'],
  ["ario/directory", "[]"],
]);

async function miniArchive(
  mutate: (
    document: Parameters<AutoRecyclerAcquisition["save"]>[0],
  ) => Parameters<AutoRecyclerAcquisition["save"]>[0] = (doc) => doc,
) {
  const documents: Parameters<AutoRecyclerAcquisition["save"]>[0][] = [];
  const bodies = new Map<string, Uint8Array>();
  const cache = new Map<string, string>();
  let now = asOf;

  const reader = autoRecyclerReader({
    stack: "cloudflare",
    now: () => now,
    save: async (doc, bytes) => {
      documents.push(mutate(doc));

      if (bytes) bodies.set(doc.sha256, bytes);
    },
    capture: async (key, acquire) => {
      const prior = cache.get(key);

      if (prior) return prior;
      const value = await acquire();
      cache.set(key, value);

      return value;
    },
    receive: async (request, consume) => {
      const html = request.url === "https://ario.autorecycler.io/";
      const js = request.url.endsWith(".js");
      const key = html ? "ario/bootstrap" : js ? "ario/bundle" : "ario/directory";
      now += 2300;

      return consume(
        new Response(raws.get(key), {
          headers: {
            "content-type": html ? "text/html" : js ? "text/javascript" : "application/json",
          },
        }),
        { id: crypto.randomUUID(), sent: now - 30, received: now - 10 },
      );
    },
  });

  expect(await reader({ kind: "directory" })).toBe("[]");
  expect(await reader({ kind: "directory" })).toBe("[]");
  expect(documents.length).toBe(3);
  expect(bodies.size).toBe(1);
  const bytes = new TextEncoder().encode(JSON.stringify({ runId, asOf, day, documents }));

  return { files: bodies, input: { day, runId, manifest: autoRecyclerDigest(bytes) }, bytes };
}

test("verifies exact body, phase, reused captures and shared bootstrap pace", async () => {
  const good = await miniArchive();
  const archive = openAutoRecyclerArchive(good.input, good.bytes);
  expect(() => archive.close()).toThrow("Unused");
  const doc = archive.read({ kind: "directory" });
  expect(doc.url).toBe(autoRecyclerDestination({ kind: "directory" }).url);
  const body = good.files.get(doc.sha256);

  if (!body) throw Error("Missing captured fixture");
  expect(autoRecyclerResponseBody(doc, body)).toBe("[]");
  expect(() => autoRecyclerResponseBody(doc, new Uint8Array([1]))).toThrow("checksum");
  expect(() => archive.read({ kind: "directory" })).toThrow("Repeated");
  archive.close();

  const early = await miniArchive((receipt) =>
    receipt.key === "ario/bundle" ? { ...receipt, sent: receipt.sent - 120 } : receipt,
  );

  expect(() => openAutoRecyclerArchive(early.input, early.bytes)).toThrow("pacing");
});
