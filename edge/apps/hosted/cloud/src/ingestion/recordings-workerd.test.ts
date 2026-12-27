import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const CLOUD_ROOT = resolve(import.meta.dirname, "../..");
const REPO_ROOT = resolve(CLOUD_ROOT, "../../../..");
const PAGE_RECORDER_MODULE = resolve(REPO_ROOT, "src/server/ingestion/page-recorder.ts");
const FETCH_SHIM_MODULE = resolve(REPO_ROOT, "scripts/ingestion-http-worker/fetch-shim.ts");

function resolveWorkerdBinary(): string {
  const cloudRequire = createRequire(join(CLOUD_ROOT, "package.json"));
  const alchemyRequire = createRequire(cloudRequire.resolve("alchemy/Cloudflare/Workers"));

  const runtimeRequire = createRequire(
    alchemyRequire.resolve("@alchemy.run/cloudflare-runtime/package.json"),
  );

  return runtimeRequire.resolve("workerd/bin/workerd");
}

describe("workerd real-runtime proofs for HTTP Worker binary-framed recorder", () => {
  test("proves fail-open on hanging/500 R2 bindings, POST request body capture, and bounded memory inside real workerd", async () => {
    const workerdBin = resolveWorkerdBinary();
    const scratch = mkdtempSync(join(tmpdir(), "jyi-workerd-recorder-"));

    try {
      const workerEntry = join(scratch, "worker-entry.ts");

      writeFileSync(
        workerEntry,
        `
import { createHash } from "node:crypto";
import {
  ChunkRecorder,
  createR2BucketRecordingSink,
  decodeRecordingBundle,
  runWithChunkRecorder,
  WORKER_MAX_BUNDLE_COMPRESSED_BYTES,
  WORKER_MAX_PAGE_RAW_BYTES,
  type RecordingsR2Bucket,
} from ${JSON.stringify(PAGE_RECORDER_MODULE)};
import {
  runWithWorkerFetchDiagnostics,
  wrapWorkerFetch,
} from ${JSON.stringify(FETCH_SHIM_MODULE)};

function makeIncompressiblePayload(seed: number, totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let x = (seed * 2654435761 + 1) >>> 0;
  for (let i = 0; i < totalBytes; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
    if (i + 1 < totalBytes) out[i + 1] = (x >>> 8) & 0xff;
    if (i + 2 < totalBytes) out[i + 2] = (x >>> 16) & 0xff;
    if (i + 3 < totalBytes) out[i + 3] = (x >>> 24) & 0xff;
  }
  return out;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode");

    if (mode === "hanging-r2" || mode === "error-500-r2" || mode === "healthy-r2") {
      const stored = new Map<string, Uint8Array>();
      const bucket: RecordingsR2Bucket = {
        put: async (key, value) => {
          if (mode === "hanging-r2") return new Promise<void>(() => {});
          if (mode === "error-500-r2") throw new Error("R2 internal error 500");
          const bytes =
            value instanceof Uint8Array
              ? new Uint8Array(value)
              : typeof value === "string"
                ? new TextEncoder().encode(value)
                : new Uint8Array(value);
          stored.set(key, bytes);
        },
      };

      const warnings: string[] = [];
      const recorder = new ChunkRecorder({
        source: "speedys",
        day: "2026-12-27",
        runId: "workerd-" + mode,
        chunkSeq: 1,
        sink: createR2BucketRecordingSink(bucket),
        maxPageRawBytes: WORKER_MAX_PAGE_RAW_BYTES,
        maxBundleCompressedBytes: WORKER_MAX_BUNDLE_COMPRESSED_BYTES,
        uploadTimeoutMs: mode === "hanging-r2" ? 120 : 5_000,
        onWarning: (msg) => warnings.push(msg),
      });

      let upstreamCalls = 0;
      const bodyText = "<html><body><h1>Speedys Yard Inventory</h1><p>VIN 1HGCM82633A004352</p></body></html>";
      const expectedSha = createHash("sha256").update(bodyText).digest("hex");
      const shimmedFetch = wrapWorkerFetch(async (input) => {
        upstreamCalls += 1;
        const target = typeof input === "string" ? input : String(input);
        const res = new Response(bodyText, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cf-cache-status": "HIT",
            age: "19",
            "set-cookie": "secret=1",
            authorization: "Bearer should-strip",
          },
        });
        Object.defineProperty(res, "url", { value: target + "?resolved=1", enumerable: true, configurable: true });
        return res;
      });

      const startedAt = Date.now();
      const observed = await runWithWorkerFetchDiagnostics(() =>
        runWithChunkRecorder(recorder, async () => {
          const res = await shimmedFetch("https://speedys.example.com/search", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ make: "HONDA", api_key: "secret-should-redact" }),
          });
          const text = await res.text();
          return {
            status: res.status,
            finalUrl: res.url,
            text,
            sha256: createHash("sha256").update(text).digest("hex"),
          };
        }),
      );
      const flush = await recorder.finishAndUpload();
      const elapsedMs = Date.now() - startedAt;

      let decodedCount = 0;
      let decodedHeader: Record<string, unknown> | null = null;
      let decodedBodySha = "";
      if (mode === "healthy-r2") {
        const bundle = stored.get(flush.key);
        if (!bundle) return Response.json({ ok: false, error: "missing bundle" }, { status: 500 });
        const pages = decodeRecordingBundle(bundle);
        decodedCount = pages.length;
        decodedHeader = (pages[0]?.header ?? null) as unknown as Record<string, unknown>;
        decodedBodySha = createHash("sha256").update(pages[0]?.body ?? new Uint8Array()).digest("hex");
      }

      return Response.json({
        ok: true,
        mode,
        upstreamCalls,
        expectedSha,
        observed,
        flush,
        elapsedMs,
        warningsCount: warnings.length,
        storedKeys: [...stored.keys()],
        decodedCount,
        decodedHeader,
        decodedBodySha,
      });
    }

    if (mode === "bounded-memory") {
      const stored = new Map<string, Uint8Array>();
      const bucket: RecordingsR2Bucket = {
        put: async (key, value) => {
          const bytes =
            value instanceof Uint8Array
              ? new Uint8Array(value)
              : typeof value === "string"
                ? new TextEncoder().encode(value)
                : new Uint8Array(value);
          stored.set(key, bytes);
        },
      };

      const recorder = new ChunkRecorder({
        source: "bigd",
        day: "2026-12-27",
        runId: "workerd-memory",
        chunkSeq: 1,
        sink: createR2BucketRecordingSink(bucket),
        maxPageRawBytes: WORKER_MAX_PAGE_RAW_BYTES,
        maxBundleCompressedBytes: WORKER_MAX_BUNDLE_COMPRESSED_BYTES,
        uploadTimeoutMs: 5_000,
      });

      const pageBytes = 3_500_000;
      const pageCount = 4;
      const shimmedFetch = wrapWorkerFetch(async (input) => {
        const u = new URL(typeof input === "string" ? input : String(input));
        const idx = Number(u.searchParams.get("p") ?? "1");
        const payload = makeIncompressiblePayload(idx, pageBytes);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let off = 0; off < payload.byteLength; off += 65_536) {
              controller.enqueue(payload.subarray(off, Math.min(payload.byteLength, off + 65_536)));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      });

      const callerSizes: number[] = [];
      await runWithChunkRecorder(recorder, async () => {
        for (let p = 1; p <= pageCount; p += 1) {
          const res = await shimmedFetch("https://bigd.example.com/page?p=" + String(p));
          const buf = await res.arrayBuffer();
          callerSizes.push(buf.byteLength);
        }
      });

      const flush = await recorder.finishAndUpload();
      const bundle = stored.get(flush.key);
      if (!bundle) {
        return Response.json({ ok: false, error: "bundle not uploaded", flush }, { status: 500 });
      }
      const pages = decodeRecordingBundle(bundle);

      return Response.json({
        ok: true,
        callerSizes,
        flush,
        uploadedBytes: bundle.byteLength,
        maxBundleCap: WORKER_MAX_BUNDLE_COMPRESSED_BYTES,
        pageCount: pages.length,
        truncatedCount: pages.filter((p) => p.header.truncated).length,
      });
    }

    return new Response("unknown mode", { status: 400 });
  },
};
`,
      );

      const built = await Bun.build({
        entrypoints: [workerEntry],
        outdir: scratch,
        naming: "target.js",
        target: "node",
        format: "esm",
        external: ["node:*"],
      });

      expect(built.success).toBe(true);

      writeFileSync(
        join(scratch, "judge.js"),
        `
export default {
  async test(_ctrl, env) {
    // 1. Slow/hanging R2 binding must fail open within bounded timeout and return intact HTTP 200.
    const hanging = await env.TARGET.fetch("http://target/?mode=hanging-r2").then((r) => r.json());
    if (!hanging.ok || hanging.observed.status !== 200 || hanging.observed.sha256 !== hanging.expectedSha) {
      throw new Error("Hanging R2 failed or altered body: " + JSON.stringify(hanging));
    }
    if (hanging.flush.uploaded !== false || !String(hanging.flush.error || "").includes("timed out")) {
      throw new Error("Hanging R2 did not time out cleanly: " + JSON.stringify(hanging.flush));
    }
    if (hanging.elapsedMs > 2000 || hanging.upstreamCalls !== 1) {
      throw new Error("Hanging R2 timing/call mismatch: " + JSON.stringify(hanging));
    }

    // 2. 500-error R2 binding must fail open and return intact HTTP 200.
    const err500 = await env.TARGET.fetch("http://target/?mode=error-500-r2").then((r) => r.json());
    if (!err500.ok || err500.observed.status !== 200 || err500.observed.sha256 !== err500.expectedSha) {
      throw new Error("500-error R2 failed or altered body: " + JSON.stringify(err500));
    }
    if (err500.flush.uploaded !== false || !String(err500.flush.error || "").includes("500")) {
      throw new Error("500-error R2 did not report error cleanly: " + JSON.stringify(err500.flush));
    }

    // 3. Healthy R2 binding writes one .rec bundle with redacted POST body & headers and exact SHA-256.
    const healthy = await env.TARGET.fetch("http://target/?mode=healthy-r2").then((r) => r.json());
    if (!healthy.ok || !healthy.flush.uploaded || healthy.storedKeys.length !== 1) {
      throw new Error("Healthy R2 failed: " + JSON.stringify(healthy));
    }
    if (!healthy.storedKeys[0].endsWith(".rec")) {
      throw new Error("Expected .rec bundle key, got " + healthy.storedKeys[0]);
    }
    if (healthy.decodedCount !== 1 || healthy.decodedBodySha !== healthy.expectedSha) {
      throw new Error("Healthy R2 SHA mismatch: " + JSON.stringify(healthy));
    }
    if (healthy.decodedHeader.cfCacheStatus !== "HIT" || healthy.decodedHeader.ageSeconds !== 19) {
      throw new Error("Healthy R2 missing cache headers: " + JSON.stringify(healthy.decodedHeader));
    }
    if (healthy.decodedHeader.requestContentType !== "application/json") {
      throw new Error("Healthy R2 missing requestContentType: " + JSON.stringify(healthy.decodedHeader));
    }
    if (healthy.decodedHeader.requestBody !== '{"make":"HONDA","api_key":"[REDACTED]"}') {
      throw new Error("Healthy R2 requestBody redaction mismatch: " + JSON.stringify(healthy.decodedHeader));
    }
    if (healthy.decodedHeader.headers["set-cookie"] || healthy.decodedHeader.headers["authorization"]) {
      throw new Error("Healthy R2 leaked sensitive headers: " + JSON.stringify(healthy.decodedHeader.headers));
    }

    // 4. Bounded memory on real workerd under multi-MB incompressible chunk exceeding 6 MiB cap.
    const mem = await env.TARGET.fetch("http://target/?mode=bounded-memory").then((r) => r.json());
    if (
      !mem.ok ||
      !mem.flush.uploaded ||
      mem.maxBundleCap !== 6 * 1024 * 1024 ||
      mem.uploadedBytes > mem.maxBundleCap ||
      mem.truncatedCount < 1
    ) {
      throw new Error("Bounded memory test failed: " + JSON.stringify(mem));
    }
    for (const size of mem.callerSizes) {
      if (size !== 3500000) {
        throw new Error("Caller body was truncated by recorder: " + JSON.stringify(mem.callerSizes));
      }
    }
  },
};
`,
      );

      writeFileSync(
        join(scratch, "worker.capnp"),
        `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  services = [
    (
      name = "target",
      worker = (
        compatibilityDate = "2026-09-08",
        compatibilityFlags = ["nodejs_compat"],
        globalOutbound = "deny",
        modules = [(name = "target.js", esModule = embed "target.js")],
      )
    ),
    (
      name = "judge",
      worker = (
        compatibilityDate = "2026-09-08",
        compatibilityFlags = ["nodejs_compat"],
        globalOutbound = "deny",
        modules = [(name = "judge.js", esModule = embed "judge.js")],
        bindings = [(name = "TARGET", service = "target")],
      )
    ),
    (name = "deny", network = (allow = [])),
  ]
);
`,
      );

      const run = spawnSync(workerdBin, ["test", "--experimental", "worker.capnp", "judge"], {
        cwd: scratch,
        encoding: "utf8",
        timeout: 45_000,
      });

      if (run.status !== 0) {
        throw new Error(
          `workerd recorder proof failed (status=${String(run.status)}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`,
        );
      }

      expect(run.status).toBe(0);
      expect(run.stderr).not.toContain("exceededMemory");
      expect(run.stderr).not.toContain("uncaught exception");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 45_000);
});
