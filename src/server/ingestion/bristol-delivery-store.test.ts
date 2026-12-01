import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ListBlobResult, PutBlobResult } from "@vercel/blob";
import {
  bristolDeliveryWriter,
  readBristolDeliveries,
} from "./bristol-delivery-store";
import { bristolStepPrefix } from "./bristol-delivery-receipt";

const step = { runId: "run", stepId: "step", attempt: 1 };
const id = randomUUID();
const batch = { id, rows: 2, dispatches: 3 };
const invocation = randomUUID();
const record = (name: string, value: unknown) => {
  const pathname = bristolStepPrefix(step) + invocation + "/" + name;
  const body = JSON.stringify(value);
  const metadata = {
    pathname,
    url: "https://private.example/" + pathname,
    downloadUrl: "https://private.example/" + pathname,
    size: Buffer.byteLength(body),
    uploadedAt: new Date(),
    etag: "content-etag",
  };
  return { body, metadata };
};
const plan = record("plan.json", { kind: "plan", batches: [batch] });
const terminal = record(id + ".json", {
  kind: "terminal",
  id,
  attempts: [201],
});

test("publishes immutable names in a separate namespace without raw response or transport data", async () => {
  const paths: string[] = [];
  const write = bristolDeliveryWriter(step, "fixture", {
    async put(path, body, options): Promise<PutBlobResult> {
      expect(typeof body).toBe("string");
      expect(options).toMatchObject({
        token: "fixture",
        access: "private",
        allowOverwrite: false,
        addRandomSuffix: false,
      });
      paths.push(path);
      return {
        pathname: path,
        url: path,
        downloadUrl: path,
        contentType: "application/json",
        contentDisposition: "inline",
        etag: "test",
      };
    },
  });
  await write({ kind: "plan", batches: [batch] });
  await write({ kind: "terminal", id, attempts: [201] });
  expect(
    new Set(paths.map((path) => path.slice(0, path.lastIndexOf("/")))).size,
  ).toBe(1);
  expect(paths.map((path) => path.split("/").at(-1))).toEqual([
    "plan.json",
    id + ".json",
  ]);
  expect(paths.every((path) => path.startsWith(bristolStepPrefix(step)))).toBe(
    true,
  );
});

const source = (pages: ListBlobResult[], change = "") => ({
  async list(options?: { prefix?: string; cursor?: string }) {
    expect(options?.prefix).toBe(bristolStepPrefix(step));
    if (options?.cursor) expect(options.cursor).toBe("second");
    const page = pages.shift();
    if (!page) throw Error("Unexpected fixture page");
    return page;
  },
  async get(path: string, options: { access: string; useCache?: boolean }) {
    expect(options).toMatchObject({ access: "private", useCache: false });
    const row = [plan, terminal].find((v) => v.metadata.pathname === path);
    if (!row || change === "gone") return null;
    return {
      statusCode: 200 as const,
      headers: new Headers(),
      stream:
        new Response(change === "short" ? "" : row.body).body ??
        new ReadableStream<Uint8Array>(),
      blob: {
        ...row.metadata,
        etag: change === "changed" ? "other" : row.metadata.etag,
        contentType: "application/json",
        contentDisposition: "inline",
        cacheControl: "",
      },
    };
  },
});

test("reads both receipt pages with exact scope, size and object provenance", async () => {
  const pages = [
    { blobs: [plan.metadata], hasMore: true, cursor: "second" },
    { blobs: [terminal.metadata], hasMore: false },
  ];
  expect(await readBristolDeliveries([step], "fixture", source(pages))).toEqual(
    { reports: [batch], failedReportIds: [] },
  );
  expect(pages).toHaveLength(0);
});

test("rejects absent cursors, missing, cross-step, oversized or replaced objects and partial bodies", async () => {
  for (const pages of [
    [{ blobs: [], hasMore: false }],
    [{ blobs: [plan.metadata], hasMore: true }],
    [
      { blobs: [plan.metadata], hasMore: true, cursor: "second" },
      { blobs: [plan.metadata], hasMore: true, cursor: "second" },
    ],
    [{ blobs: [{ ...plan.metadata, pathname: "outside" }], hasMore: false }],
    [{ blobs: [{ ...plan.metadata, size: 16385 }], hasMore: false }],
    [
      {
        blobs: Array.from({ length: 66 }, () => plan.metadata),
        hasMore: false,
      },
    ],
  ]) {
    await expect(
      readBristolDeliveries([step], "fixture", source(pages)),
    ).rejects.toThrow();
  }
  for (const change of ["gone", "short", "changed"])
    await expect(
      readBristolDeliveries(
        [step],
        "fixture",
        source([{ blobs: [plan.metadata], hasMore: false }], change),
      ),
    ).rejects.toThrow();
});
