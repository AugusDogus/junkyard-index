import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { z } from "zod";
import { iisCards } from "./urgiis-catalog";

const archive = z
  .object({
    requests: z.array(
      z.object({ key: z.string(), status: z.string(), sha256: z.string() }),
    ),
    bodies: z.record(z.string()),
  })
  .parse(
    JSON.parse(
      brotliDecompressSync(
        readFileSync(
          new URL(
            "./urgiis-test-fixtures/cap-investigation.json.br",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );
function capture(key: string) {
  const receipt = archive.requests.find((r) => r.key === key);
  const body = receipt && archive.bodies[receipt.sha256];
  if (!receipt || receipt.status !== "200" || !body)
    throw new Error("Missing successful cap investigation response: " + key);
  expect(createHash("sha256").update(body).digest("hex")).toBe(receipt.sha256);
  return body;
}

test("Heritage's unsupported query variants do not enumerate beyond its first 30 donors", () => {
  const site = {
    origin: "https://heritageautoparts.com",
    urgid: "NN36",
    pathStyle: "parts" as const,
  };
  const model = iisCards(capture("heritage-model"), site);
  expect(model.records).toHaveLength(30);
  for (const key of [
    "heritage-yr-query",
    "heritage-stock-query",
    "heritage-pagenum",
    "heritage-offset",
    "heritage-sort",
    "heritage-start",
    "heritage-paged",
  ])
    expect(iisCards(capture(key), site).records).toEqual(model.records);
});
