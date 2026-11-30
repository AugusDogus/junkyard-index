import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { chesterfieldOrigin } from "../../scripts/runtime/chesterfield-fixture.ts";
import {
  ChesterfieldCatalog,
  type ChesterfieldEvidence,
  ChesterfieldEvidenceError,
  resumeChesterfield,
} from "./census.ts";
import { parseChesterfieldForm } from "./form.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("failed Chesterfield rows retain the last checkpoint and a clean retry stages identical donors", async () => {
  const response = await chesterfieldOrigin(
    new Request("https://fixture.invalid/chesterfield/page/0"),
  );

  const body = await response.text();
  const { lower, upper, makes } = parseChesterfieldForm(body);

  const input = Schema.decodeUnknownSync(ChesterfieldCatalog)({
    asOfMs: Date.UTC(2026, 10, 12, 18),
    previousAcceptedCount: null,
    appOrigin: "https://example.invalid",
    directory: { lower, upper, makes },
    queries: [{ makeId: "1", modelId: "1" }],
    controls: ["Richmond", "Fort Lee", "Southside"].map((yard, i) => ({
      yard,
      stock: String(i + 1).padStart(12, "0"),
      identity: "0".repeat(64),
    })),
  });

  let reads = 0;
  let nativeBody = body;
  let failPhoto: string | null = null;

  const evidence: ChesterfieldEvidence = {
    page: () =>
      Effect.sync(() => {
        reads++;
        const bytes = new TextEncoder().encode(nativeBody);

        return { bytes, length: bytes.length, sha256: sha(bytes) };
      }),
    photo: (blob) =>
      Effect.suspend(() => {
        reads++;

        if (blob === failPhoto)
          return Effect.fail(
            new ChesterfieldEvidenceError({ message: "missing verified photo " + blob }),
          );
        const bytes = new TextEncoder().encode("verified " + blob);

        return Effect.succeed({ bytes, sha256: sha(bytes) });
      }),
  };

  const first = await Effect.runPromise(resumeChesterfield(input, evidence, null));
  expect(first.reads).toBe(32);
  expect(first.vehicles).toHaveLength(31);
  const saved = first.checkpoint;

  if (!saved) throw new Error("Missing row-boundary checkpoint.");
  const resume = () => Effect.runPromise(resumeChesterfield(input, evidence, saved));

  expect((await resume()).vehicles[0]?.stockNumber).toBe("000000000032");
  const previous = structuredClone(saved);
  failPhoto = "35";
  await expect(resume()).rejects.toThrow("missing verified photo 35");
  expect(saved).toEqual(previous);
  failPhoto = null;
  const retried = await resume();
  expect(await resume()).toEqual(retried);

  nativeBody = body.replace("2.4 L", "4.0 L");
  await expect(resume()).rejects.toThrow("resumed page changed");
  expect(saved).toEqual(previous);
  nativeBody = body;
  reads = 0;
  await expect(
    Effect.runPromise(resumeChesterfield({ ...input, asOfMs: input.asOfMs + 1 }, evidence, saved)),
  ).rejects.toThrow("does not match catalog");
  await expect(
    Effect.runPromise(resumeChesterfield(input, evidence, { ...saved, body: saved.body + " " })),
  ).rejects.toThrow("checkpoint bytes changed");
  expect(reads).toBe(0);
});
