import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  buildRecordingChunkKey,
  ChunkRecorder,
  CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
  CONTAINER_MAX_PAGE_RAW_BYTES,
  createHttpRecordingSink,
  decodeRecordingBundle,
  MAX_RECORDED_REQUEST_BODY_BYTES,
  recordCapturedPage,
  runWithChunkRecorder,
  sanitizeRecordedHeaders,
  wrapFetchWithPageRecorder,
  type ChunkRecordingSink,
  type DecodedRecordedPage,
} from "./page-recorder";
import { createIngestionContainerHandler } from "../../../scripts/ingestion-container/server";

function makeStreamingChunkResponse(
  totalBytes: number,
  chunkFactory: (offset: number, size: number) => Uint8Array,
  init: ResponseInit & { readonly url?: string },
): Response {
  const sliceSize = 64 * 1024;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const len = Math.min(sliceSize, totalBytes - sent);
      controller.enqueue(chunkFactory(sent, len));
      sent += len;
    },
  });
  const response = new Response(stream, init);
  if (init.url) {
    Object.defineProperty(response, "url", {
      value: init.url,
      enumerable: true,
      configurable: true,
    });
  }
  return response;
}

function createStrictReplayFetcher(pages: readonly DecodedRecordedPage[]) {
  const byTuple = new Map<string, DecodedRecordedPage>();
  for (const page of pages) {
    const key = JSON.stringify([
      page.header.method.toUpperCase(),
      page.header.url,
      page.header.requestBody ?? null,
    ]);
    byTuple.set(key, page);
  }
  return (method: string, url: string, requestBody: string | null) => {
    const key = JSON.stringify([method.toUpperCase(), url, requestBody]);
    const hit = byTuple.get(key);
    if (!hit) {
      throw new Error(
        `Replay miss: no recorded response for (${method.toUpperCase()}, ${url}, ${String(requestBody)})`,
      );
    }
    return {
      status: hit.header.status,
      text: new TextDecoder().decode(hit.body),
      header: hit.header,
    };
  };
}

describe("ChunkRecorder 50 MiB Stricker container proof", () => {
  test("streams realistic 50 MiB Hollander HTML into a single <16 MiB binary framed .rec bundle with bounded RSS and exact SHA-256", async () => {
    const fiftyMiB = 50 * 1024 * 1024;
    const htmlRow =
      '<tr data-stock="STK012345"><td>2018</td><td>HONDA</td><td>CIVIC EX</td><td>1HGCM82633A004352</td><td>ROW 14</td><td>SILVER</td><td>2026-12-20</td></tr>\n';
    const rowPattern = Buffer.from(
      htmlRow.repeat(Math.ceil((64 * 1024) / htmlRow.length)),
      "utf8",
    );

    const expectedHash = createHash("sha256");
    let remainingForHash = fiftyMiB;
    while (remainingForHash > 0) {
      const len = Math.min(64 * 1024, remainingForHash);
      expectedHash.update(rowPattern.subarray(0, len));
      remainingForHash -= len;
    }
    const expectedSha256 = expectedHash.digest("hex");

    const uploaded = new Map<string, Uint8Array>();
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        expect(request.method).toBe("PUT");
        expect(request.headers.get("authorization")).toBe("Bearer test-secret");
        const contentLength = Number(request.headers.get("content-length"));
        expect(contentLength).toBeGreaterThan(0);
        expect(contentLength).toBeLessThanOrEqual(
          CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
        );
        const key = url.pathname.replace(/^\/internal\/recordings\//u, "");
        const bytes = new Uint8Array(await request.arrayBuffer());
        expect(bytes.byteLength).toBe(contentLength);
        uploaded.set(key, bytes);
        return new Response(null, { status: 204 });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const recorder = new ChunkRecorder({
        source: "hollanderstores",
        day: "2026-12-27",
        runId: "cf-hollanderstores-2026-12-27-stricker",
        chunkSeq: 1,
        sink: createHttpRecordingSink({
          baseUrl,
          secret: "test-secret",
          fetchFn: fetch,
        }),
        maxPageRawBytes: CONTAINER_MAX_PAGE_RAW_BYTES,
        maxBundleCompressedBytes: CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
        skipOrigins: [baseUrl],
      });

      let upstreamFetchCount = 0;
      const recordedFetch = wrapFetchWithPageRecorder(async () => {
        upstreamFetchCount += 1;
        return makeStreamingChunkResponse(
          fiftyMiB,
          (_offset, size) => rowPattern.subarray(0, size),
          {
            status: 200,
            url: "https://strickerauto.hollanderstores.com/inventory?all=1",
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cf-cache-status": "HIT",
              age: "42",
            },
          },
        );
      });

      const rssBefore = process.memoryUsage().rss;
      let peakRss = rssBefore;
      const callerHash = createHash("sha256");
      let callerBytes = 0;

      await runWithChunkRecorder(recorder, async () => {
        const res = await recordedFetch(
          "https://strickerauto.hollanderstores.com/inventory",
        );
        expect(res.status).toBe(200);
        expect(res.url).toBe(
          "https://strickerauto.hollanderstores.com/inventory?all=1",
        );
        const reader = res.body?.getReader();
        expect(reader).toBeDefined();
        if (!reader) return;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          callerHash.update(value);
          callerBytes += value.byteLength;
          const rssNow = process.memoryUsage().rss;
          if (rssNow > peakRss) peakRss = rssNow;
        }
      });

      const flush = await recorder.finishAndUpload();
      const rssAfter = process.memoryUsage().rss;
      if (rssAfter > peakRss) peakRss = rssAfter;
      const peakRssDeltaMiB = (peakRss - rssBefore) / (1024 * 1024);

      expect(upstreamFetchCount).toBe(1);
      expect(callerBytes).toBe(fiftyMiB);
      expect(callerHash.digest("hex")).toBe(expectedSha256);
      expect(flush.uploaded).toBe(true);
      expect(flush.pages).toBe(1);
      expect(flush.truncatedPages).toBe(0);
      expect(flush.bundleBytes).toBeLessThan(
        CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
      );
      expect(peakRssDeltaMiB).toBeLessThan(200);
      expect(uploaded.size).toBe(1);

      const expectedKey = buildRecordingChunkKey({
        day: "2026-12-27",
        source: "hollanderstores",
        runId: "cf-hollanderstores-2026-12-27-stricker",
        chunkSeq: 1,
      });
      const bundle = uploaded.get(expectedKey);
      expect(bundle).toBeDefined();
      if (!bundle) return;

      const pages = decodeRecordingBundle(bundle);
      expect(pages).toHaveLength(1);
      const page = pages[0];
      expect(page).toBeDefined();
      if (!page) return;
      expect(page.header.seq).toBe(1);
      expect(page.header.url).toBe(
        "https://strickerauto.hollanderstores.com/inventory",
      );
      expect(page.header.finalUrl).toBe(
        "https://strickerauto.hollanderstores.com/inventory?all=1",
      );
      expect(page.header.status).toBe(200);
      expect(page.header.cfCacheStatus).toBe("HIT");
      expect(page.header.ageSeconds).toBe(42);
      expect(page.header.rawBytes).toBe(fiftyMiB);
      expect(page.header.sha256).toBe(expectedSha256);
      expect(page.header.truncated).toBe(false);
      expect(page.body.byteLength).toBe(fiftyMiB);
      expect(createHash("sha256").update(page.body).digest("hex")).toBe(
        expectedSha256,
      );
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("cleanly truncates an oversized 56 MiB incompressible payload with truncated=true without throwing or altering caller body", async () => {
    const fiftySixMiB = 56 * 1024 * 1024;
    const randomPool = Array.from({ length: 16 }, () => randomBytes(64 * 1024));
    const uploaded: { key: string; bytes: Uint8Array }[] = [];
    const sink: ChunkRecordingSink = {
      upload: async (key, bytes) => {
        uploaded.push({ key, bytes: new Uint8Array(bytes) });
      },
    };

    const recorder = new ChunkRecorder({
      source: "hollanderstores",
      day: "2026-12-27",
      runId: "cf-hollanderstores-oversized",
      chunkSeq: 2,
      sink,
      maxPageRawBytes: CONTAINER_MAX_PAGE_RAW_BYTES,
      maxBundleCompressedBytes: CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
    });

    const recordedFetch = wrapFetchWithPageRecorder(async () =>
      makeStreamingChunkResponse(
        fiftySixMiB,
        (offset, size) => {
          const base = randomPool[(offset >>> 16) % randomPool.length];
          const copy = new Uint8Array(size);
          if (base) copy.set(base.subarray(0, size));
          const view = new DataView(copy.buffer);
          if (size >= 4) view.setUint32(0, offset);
          return copy;
        },
        {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        },
      ),
    );

    let callerBytes = 0;
    await runWithChunkRecorder(recorder, async () => {
      const res = await recordedFetch("https://example.com/huge-random.bin");
      const reader = res.body?.getReader();
      if (!reader) return;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        callerBytes += value.byteLength;
      }
    });

    const flush = await recorder.finishAndUpload();
    expect(callerBytes).toBe(fiftySixMiB);
    expect(flush.uploaded).toBe(true);
    expect(flush.pages).toBe(1);
    expect(flush.truncatedPages).toBe(1);
    expect(flush.bundleBytes).toBeLessThanOrEqual(
      CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
    );
    expect(uploaded).toHaveLength(1);

    const pages = decodeRecordingBundle(uploaded[0]?.bytes ?? new Uint8Array());
    expect(pages).toHaveLength(1);
    expect(pages[0]?.header.truncated).toBe(true);
    expect(pages[0]?.header.rawBytes).toBeLessThan(fiftySixMiB);
  }, 30_000);
});

describe("Request body capture, credential redaction, and bigd + pickers POST-body replay proof", () => {
  test("captures Request objects, string, URLSearchParams, FormData, binary Blob/Uint8Array, >64 KiB truncation, and redacts credential fields", async () => {
    const proxyUrl =
      "http://proxyuser:secretpass_country-US_session-abcd1234@rp.evomi.com:1000";
    const uploaded: Uint8Array[] = [];
    const recorder = new ChunkRecorder({
      source: "pickers",
      day: "2026-12-27",
      runId: "run-req-capture",
      chunkSeq: 1,
      sink: {
        upload: async (_key, bytes) => {
          uploaded.push(new Uint8Array(bytes));
        },
      },
    });

    const receivedBodiesByBaseFetch: string[] = [];
    const recordedFetch = wrapFetchWithPageRecorder(async (input, init) => {
      // Prove caller's Request object or init.body arrives completely unconsumed!
      if (input instanceof Request) {
        receivedBodiesByBaseFetch.push(await input.text());
      } else if (typeof init?.body === "string") {
        receivedBodiesByBaseFetch.push(init.body);
      } else if (init?.body instanceof URLSearchParams) {
        receivedBodiesByBaseFetch.push(init.body.toString());
      } else {
        receivedBodiesByBaseFetch.push("[other]");
      }
      return new Response("ok", {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "session=secret",
          authorization: "Bearer leak",
          "x-api-key": "leak-key",
        },
      });
    });

    const hugePayload = JSON.stringify({
      make: "FORD",
      pad: "x".repeat(MAX_RECORDED_REQUEST_BODY_BYTES + 4_000),
    });
    const form = new FormData();
    form.append("VehicleMake", "HONDA");
    form.append("api_key", "super-secret-form-key");
    form.append("access_token", "tok-123");

    const sanitizedHdrs = sanitizeRecordedHeaders(
      [
        ["Authorization", "Bearer top-secret-token"],
        ["Proxy-Authorization", "Basic dXNlcjpwYXNz"],
        ["Cookie", "session=supersecret"],
        ["Set-Cookie", "sid=xyz; HttpOnly"],
        ["X-Api-Key", "api-key-999"],
        ["X-Proxy-Trace", `routed via ${proxyUrl}`],
      ],
      proxyUrl,
    );
    expect(sanitizedHdrs.headers["authorization"]).toBeUndefined();
    expect(sanitizedHdrs.headers["proxy-authorization"]).toBeUndefined();
    expect(sanitizedHdrs.headers["cookie"]).toBeUndefined();
    expect(sanitizedHdrs.headers["set-cookie"]).toBeUndefined();
    expect(sanitizedHdrs.headers["x-api-key"]).toBeUndefined();
    expect(sanitizedHdrs.headers["x-proxy-trace"]).toContain("[REDACTED_PROXY]");

    await runWithChunkRecorder(recorder, async () => {
      // 1. Request object with JSON body containing sensitive fields
      const reqObj = new Request("https://vinplus.example.com/searchVehicleHttp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          make: "HONDA",
          password: "hunter2",
          apiKey: "vp-secret-1",
          refresh_token: "rt-999",
          proxyUrl,
        }),
      });
      expect(await (await recordedFetch(reqObj)).text()).toBe("ok");

      // 2. URLSearchParams with sensitive fields
      const usp = new URLSearchParams({
        VehicleMake: "FORD",
        passwd: "bad-password",
        token: "secret-tok",
      });
      expect(
        await (
          await recordedFetch("https://pickerstxk.com/Home/Inventory", {
            method: "POST",
            body: usp,
            proxy: proxyUrl,
          } as RequestInit)
        ).text(),
      ).toBe("ok");

      // 3. FormData with sensitive fields
      expect(
        await (
          await recordedFetch("https://pickerstxk.com/Home/Upload", {
            method: "POST",
            body: form,
          })
        ).text(),
      ).toBe("ok");

      // 4. Binary Uint8Array
      expect(
        await (
          await recordedFetch("https://pickerstxk.com/bin", {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: new Uint8Array([0x00, 0x01, 0xff, 0xfe]),
          })
        ).text(),
      ).toBe("ok");

      // 5. Oversized >64 KiB JSON body
      expect(
        await (
          await recordedFetch("https://pickerstxk.com/huge", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: hugePayload,
          })
        ).text(),
      ).toBe("ok");
    });

    const flush = await recorder.finishAndUpload();
    expect(flush.uploaded).toBe(true);
    expect(receivedBodiesByBaseFetch[0]).toContain('"make":"HONDA"');
    expect(receivedBodiesByBaseFetch[0]).toContain('"password":"hunter2"');

    const pages = decodeRecordingBundle(uploaded[0] ?? new Uint8Array());
    expect(pages).toHaveLength(5);

    const serializedHeaders = JSON.stringify(pages.map((p) => p.header));
    expect(serializedHeaders).not.toContain("hunter2");
    expect(serializedHeaders).not.toContain("vp-secret-1");
    expect(serializedHeaders).not.toContain("rt-999");
    expect(serializedHeaders).not.toContain("secretpass");
    expect(serializedHeaders).not.toContain("bad-password");
    expect(serializedHeaders).not.toContain("secret-tok");
    expect(serializedHeaders).not.toContain("super-secret-form-key");
    expect(serializedHeaders).not.toContain("tok-123");
    expect(serializedHeaders).not.toContain("leak-key");

    const p1 = pages[0]?.header;
    expect(p1?.requestContentType).toBe("application/json");
    expect(JSON.parse(p1?.requestBody ?? "{}")).toEqual({
      make: "HONDA",
      password: "[REDACTED]",
      apiKey: "[REDACTED]",
      refresh_token: "[REDACTED]",
      proxyUrl: "[REDACTED]",
    });
    expect(p1?.requestBodyTruncated).toBe(false);
    expect(p1?.requestBodySha256).toBe(
      createHash("sha256")
        .update(p1?.requestBody ?? "")
        .digest("hex"),
    );

    const p2 = pages[1]?.header;
    expect(p2?.requestContentType).toContain("application/x-www-form-urlencoded");
    expect(p2?.requestBody).toContain("VehicleMake=FORD");
    expect(p2?.requestBody).toContain("passwd=%5BREDACTED%5D");
    expect(p2?.requestBody).toContain("token=%5BREDACTED%5D");

    const p3 = pages[2]?.header;
    expect(p3?.requestContentType).toBe("multipart/form-data");
    expect(p3?.requestBody).toContain("VehicleMake=HONDA");
    expect(p3?.requestBody).toContain("api_key=%5BREDACTED%5D");

    const p4 = pages[3]?.header;
    expect(p4?.requestBody).toBe("base64:AAH//g==");
    expect(p4?.requestBodyTruncated).toBe(false);

    const p5 = pages[4]?.header;
    expect(p5?.requestBodyTruncated).toBe(true);
    expect(Buffer.byteLength(p5?.requestBody ?? "", "utf8")).toBeLessThanOrEqual(
      MAX_RECORDED_REQUEST_BODY_BYTES,
    );
    expect(p5?.requestBodySha256).toBe(
      createHash("sha256").update(hugePayload).digest("hex"),
    );
  });

  test("records bigd and pickers chunks and replays pickers POST /searchVehicleHttp strictly by (method, url, requestBody)", async () => {
    const uploaded = new Map<string, Uint8Array>();
    const sink: ChunkRecordingSink = {
      upload: async (key, bytes) => {
        uploaded.set(key, new Uint8Array(bytes));
      },
    };

    const vinplusUrl = "https://us-central1-vinplus.cloudfunctions.net/searchVehicleHttp";
    const civicReqBody = JSON.stringify({
      locationId: "pickers_texarkana",
      make: "HONDA",
      model: "CIVIC",
    });
    const f150ReqBody = JSON.stringify({
      locationId: "pickers_texarkana",
      make: "FORD",
      model: "F-150",
    });
    const civicResp = JSON.stringify({
      vehicles: [{ stockNumber: "STK100001", vin: "1HGCM82633A004352", year: 2018 }],
    });
    const f150Resp = JSON.stringify({
      vehicles: [{ stockNumber: "STK200002", vin: "1FTFW1ET5DFC12345", year: 2015 }],
    });

    let upstreamCalls = 0;
    const recordedFetch = wrapFetchWithPageRecorder(async (input, init) => {
      upstreamCalls += 1;
      const url = typeof input === "string" ? input : String(input);
      if (url === "https://bigdautoparts.com/") {
        return new Response("challenge", { status: 403, headers: { "content-type": "text/html" } });
      }
      if (url === "https://bigdautoparts.com/inventory/") {
        return new Response("<table><tr><td>2017 SUBARU OUTBACK</td></tr></table>", {
          status: 200,
          headers: { "content-type": "text/html", "cf-cache-status": "MISS", age: "0" },
        });
      }
      if (url === "https://pickerstxk.com/Home/Inventory" && init?.method === "POST") {
        return new Response("<table><tr><td>STK100001</td><td>HONDA</td><td>CIVIC</td></tr></table>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url === vinplusUrl) {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body === civicReqBody) {
          return new Response(civicResp, {
            status: 200,
            headers: { "content-type": "application/json", "cf-cache-status": "DYNAMIC" },
          });
        }
        if (body === f150ReqBody) {
          return new Response(f150Resp, {
            status: 200,
            headers: { "content-type": "application/json", "cf-cache-status": "DYNAMIC" },
          });
        }
      }
      return new Response("not found", { status: 404 });
    });

    // 1. Record a bigd chunk via createIngestionContainerHandler.
    const bigdHandler = createIngestionContainerHandler({
      secret: "chunk-secret",
      recordingSink: sink,
      fetcher: (async (cursor: Record<string, unknown>) => {
        const warmup = await recordedFetch("https://bigdautoparts.com/");
        await warmup.text();
        const inv = await recordedFetch("https://bigdautoparts.com/inventory/");
        expect(await inv.text()).toContain("SUBARU OUTBACK");
        return {
          cursor: { ...cursor, phase: "complete" },
          status: "complete",
          pagesProcessed: 1,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        };
      }) as never,
    });

    const bigdRes = await bigdHandler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer chunk-secret", "content-type": "application/json" },
        body: JSON.stringify({
          source: "bigd",
          day: "2026-12-27",
          runId: "cf-bigd-replay-1",
          recording: { enabled: true, chunkSeq: 1 },
        }),
      }),
    );
    expect(bigdRes.status).toBe(200);

    // 2. Record a pickers chunk with two POSTs to the SAME /searchVehicleHttp URL with distinct bodies.
    const pickersHandler = createIngestionContainerHandler({
      secret: "chunk-secret",
      recordingSink: sink,
      fetcher: (async (cursor: Record<string, unknown>) => {
        const nativeRes = await recordedFetch("https://pickerstxk.com/Home/Inventory", {
          method: "POST",
          body: new URLSearchParams({ VehicleMake: "HONDA", VehicleModel: "" }),
        });
        expect(await nativeRes.text()).toContain("STK100001");

        const r1 = await recordedFetch(vinplusUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: civicReqBody,
        });
        expect(await r1.text()).toBe(civicResp);

        const r2 = await recordedFetch(vinplusUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: f150ReqBody,
        });
        expect(await r2.text()).toBe(f150Resp);

        // Also verify browser + curl capture into the same bundle with zero extra fetches.
        recordCapturedPage({
          transport: "curl",
          method: "GET",
          url: "https://pickerstxk.com/curl-probe",
          status: 200,
          headers: [["content-type", "text/html"]],
          body: "<html>curl</html>",
        });

        return {
          cursor: { ...cursor, phase: "complete" },
          status: "complete",
          pagesProcessed: 3,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        };
      }) as never,
    });

    const pickersRes = await pickersHandler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer chunk-secret", "content-type": "application/json" },
        body: JSON.stringify({
          source: "pickers",
          day: "2026-12-27",
          runId: "cf-pickers-replay-1",
          recording: { enabled: true, chunkSeq: 1 },
        }),
      }),
    );
    expect(pickersRes.status).toBe(200);
    // Zero extra upstream fetches (2 bigd + 3 pickers = 5 exact calls).
    expect(upstreamCalls).toBe(5);
    expect(uploaded.size).toBe(2);

    // 3. Decode bigd bundle & replay.
    const bigdBundle = uploaded.get(
      "recordings/v1/2026-12-27/bigd/cf-bigd-replay-1/chunk-0001.rec",
    );
    expect(bigdBundle).toBeDefined();
    const bigdPages = decodeRecordingBundle(bigdBundle ?? new Uint8Array());
    expect(bigdPages).toHaveLength(2);
    const bigdReplay = createStrictReplayFetcher(bigdPages);
    expect(bigdReplay("GET", "https://bigdautoparts.com/", null).status).toBe(403);
    expect(bigdReplay("GET", "https://bigdautoparts.com/inventory/", null).text).toContain(
      "SUBARU OUTBACK",
    );

    // 4. Decode pickers bundle & replay strictly by (method, url, requestBody).
    const pickersBundle = uploaded.get(
      "recordings/v1/2026-12-27/pickers/cf-pickers-replay-1/chunk-0001.rec",
    );
    expect(pickersBundle).toBeDefined();
    const pickersPages = decodeRecordingBundle(pickersBundle ?? new Uint8Array());
    expect(pickersPages).toHaveLength(4);
    const pickersReplay = createStrictReplayFetcher(pickersPages);

    const replayedCivic = pickersReplay("POST", vinplusUrl, civicReqBody);
    expect(replayedCivic.status).toBe(200);
    expect(replayedCivic.text).toBe(civicResp);
    expect(replayedCivic.header.requestContentType).toBe("application/json");
    expect(replayedCivic.header.requestBodySha256).toBe(
      createHash("sha256").update(civicReqBody).digest("hex"),
    );

    const replayedF150 = pickersReplay("POST", vinplusUrl, f150ReqBody);
    expect(replayedF150.status).toBe(200);
    expect(replayedF150.text).toBe(f150Resp);
    expect(replayedF150.header.requestBodySha256).toBe(
      createHash("sha256").update(f150ReqBody).digest("hex"),
    );

    // Unmatched POST body to the exact same URL MUST fail strictly.
    expect(() =>
      pickersReplay(
        "POST",
        vinplusUrl,
        JSON.stringify({ locationId: "pickers_texarkana", make: "TOYOTA", model: "CAMRY" }),
      ),
    ).toThrow("Replay miss");
  });
});
