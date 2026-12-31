import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  openGraphImagePath,
  socialCardAssetPath,
  socialCardPath,
} from "@junkyard-index/marketing/social-card";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { InventoryReader } from "./infrastructure/api-worker.ts";
import { isBuyerRead } from "./infrastructure/marketing-ingress.ts";
import {
  deserializeRequest,
  serializeResponse,
  type SerializedRequest,
} from "./infrastructure/rpc-http.ts";
import { fetchSiteAsset } from "./infrastructure/site-asset.ts";
import {
  forwardInternalPhotoRequest,
  marketingRoutes,
  resolveSocialCardAssetPath,
} from "./marketing.ts";
import {
  readMirroredPhoto,
  storeMirroredPhoto,
  storeMirroredPhotoPath,
  type DonorPhotoWriter,
} from "./photos/donor-photo-write.ts";

const VALID_ORACLE_KEY = "a".repeat(64);
const WRONG_ORACLE_KEY = "b".repeat(64);
const ORIGIN = "https://junkyardindex.com";

function makeSampleJpeg(): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(128);
  payload.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  payload[16] = 0x42;
  payload[126] = 0xff;
  payload[127] = 0xd9;

  return payload;
}

const SAMPLE_JPEG = makeSampleJpeg();

const SAMPLE_HASH = createHash("sha256").update(SAMPLE_JPEG).digest("hex");
const MIRRORED_PATH = `${storeMirroredPhotoPath}2026-12/${SAMPLE_HASH}`;

function makeMemoryPhotoBucket() {
  const stored = new Map<string, { readonly bytes: Uint8Array; readonly contentType?: string }>();

  const writer: DonorPhotoWriter = {
    put: (key, value, options) =>
      Effect.sync(() => {
        stored.set(key, {
          bytes: new Uint8Array(value),
          ...(options?.httpMetadata?.contentType !== undefined
            ? { contentType: options.httpMetadata.contentType }
            : undefined),
        });
      }),
    get: (key) =>
      Effect.sync(() => {
        const entry = stored.get(key);

        if (entry === undefined) return null;

        const copy = new Uint8Array(entry.bytes);

        return {
          size: copy.byteLength,
          ...(entry.contentType !== undefined
            ? { httpMetadata: { contentType: entry.contentType } }
            : undefined),
          bytes: () => Effect.succeed(copy),
          text: () => Effect.succeed(new TextDecoder().decode(copy)),
        };
      }),
  };

  return { stored, writer };
}

function runForward(
  request: Request,
  api: Pick<InventoryReader, "readInventoryBuffered">,
  oracleKey = VALID_ORACLE_KEY,
) {
  const url = new URL(request.url);

  return Effect.runPromise(
    forwardInternalPhotoRequest(api, HttpServerRequest.fromWeb(request), url).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ PARALLEL_ORACLE_KEY: oracleKey })),
      ),
    ),
  );
}

describe("Marketing internal mirrored photo forwarding", () => {
  test("returns 404 without a valid oracle key and never invokes the Api service binding", async () => {
    const apiCalls: SerializedRequest[] = [];

    const api: Pick<InventoryReader, "readInventoryBuffered"> = {
      readInventoryBuffered: (wire) =>
        Effect.sync(() => {
          apiCalls.push(wire);

          return { status: 201, statusText: "Created", headers: [], body: null };
        }),
    };

    const unauthPut = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "PUT",
        body: new Uint8Array(SAMPLE_JPEG),
      }),
      api,
    );

    expect(unauthPut).not.toBeNull();
    expect(unauthPut?.status).toBe(404);

    const wrongKeyPut = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${WRONG_ORACLE_KEY}` },
        body: new Uint8Array(SAMPLE_JPEG),
      }),
      api,
    );

    expect(wrongKeyPut).not.toBeNull();
    expect(wrongKeyPut?.status).toBe(404);

    const unauthGet = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, { method: "GET" }),
      api,
    );

    expect(unauthGet).not.toBeNull();
    expect(unauthGet?.status).toBe(404);
    expect(apiCalls).toEqual([]);
  });

  test("forwards authenticated PUT and GET for /internal/mirrored-photos/ through Api to DonorPhotos R2", async () => {
    const { stored, writer } = makeMemoryPhotoBucket();
    const forwarded: Array<{ readonly method: string; readonly pathname: string }> = [];

    const api: Pick<InventoryReader, "readInventoryBuffered"> = {
      readInventoryBuffered: (wire) =>
        Effect.promise(async () => {
          const webReq = deserializeRequest(wire);
          const pathname = new URL(webReq.url).pathname;
          forwarded.push({ method: webReq.method, pathname });

          const effect =
            webReq.method === "PUT"
              ? storeMirroredPhoto(pathname, writer)
              : readMirroredPhoto(pathname, writer);

          const serverRes = await Effect.runPromise(
            effect.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(webReq),
              ),
            ),
          );

          return serializeResponse(HttpServerResponse.toWeb(serverRes));
        }),
    };

    const putRes = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${VALID_ORACLE_KEY}`,
          "content-type": "image/jpeg",
        },
        body: new Uint8Array(SAMPLE_JPEG),
      }),
      api,
    );

    expect(putRes).not.toBeNull();
    expect(putRes?.status).toBe(204);
    expect(stored.get(`mirrored-photos/2026-12/${SAMPLE_HASH}`)?.contentType).toBe("image/jpeg");

    const getRes = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "GET",
        headers: { authorization: `Bearer ${VALID_ORACLE_KEY}` },
      }),
      api,
    );

    expect(getRes).not.toBeNull();
    expect(getRes?.status).toBe(200);

    if (getRes !== null) {
      const webGet = HttpServerResponse.toWeb(getRes);
      expect(webGet.headers.get("content-type")).toBe("image/jpeg");
      const bytes = new Uint8Array(await webGet.arrayBuffer());
      expect(bytes).toEqual(SAMPLE_JPEG);
    }

    expect(forwarded).toEqual([
      { method: "PUT", pathname: MIRRORED_PATH },
      { method: "GET", pathname: MIRRORED_PATH },
    ]);
  });

  test("preserves 201 Api status, rejects > 4 MB PUT payloads with 400, and ignores non-matching routes/methods", async () => {
    const apiCalls: SerializedRequest[] = [];

    const api: Pick<InventoryReader, "readInventoryBuffered"> = {
      readInventoryBuffered: (wire) =>
        Effect.sync(() => {
          apiCalls.push(wire);

          return { status: 201, statusText: "Created", headers: [], body: null };
        }),
    };

    const createdRes = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${VALID_ORACLE_KEY}` },
        body: new Uint8Array(SAMPLE_JPEG),
      }),
      api,
    );

    expect(createdRes?.status).toBe(201);
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0]?.method).toBe("PUT");
    expect(apiCalls[0]?.url).toBe(`${ORIGIN}${MIRRORED_PATH}`);

    const oversized = new Uint8Array(4_000_001);

    const oversizedRes = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${VALID_ORACLE_KEY}` },
        body: oversized,
      }),
      api,
    );

    expect(oversizedRes?.status).toBe(400);
    expect(apiCalls).toHaveLength(1);

    const deleteRes = await runForward(
      new Request(`${ORIGIN}${MIRRORED_PATH}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${VALID_ORACLE_KEY}` },
      }),
      api,
    );

    expect(deleteRes).toBeNull();

    const publicPhotoRes = await runForward(
      new Request(`${ORIGIN}/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`, {
        method: "GET",
      }),
      api,
    );

    expect(publicPhotoRes).toBeNull();
    expect(apiCalls).toHaveLength(1);
  });
});

describe("Marketing social card routing", () => {
  test("admits both /opengraph-image and versioned socialCardPath and serves the updated social-card.png bytes", async () => {
    const expectedBytes = new Uint8Array(
      readFileSync(new URL("../../../marketing/public/social-card.png", import.meta.url)),
    );

    const assets = {
      fetch: async (request: Request) => {
        const pathname = new URL(request.url).pathname;

        if (pathname === socialCardAssetPath) {
          return new Response(expectedBytes, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }

        return new Response("Not Found", { status: 404 });
      },
    };

    expect(resolveSocialCardAssetPath("/pricing")).toBeNull();

    for (const route of [openGraphImagePath, socialCardPath]) {
      expect(marketingRoutes.has(route)).toBe(true);
      expect(isBuyerRead(route, marketingRoutes)).toBe(true);

      const resolved = resolveSocialCardAssetPath(route);
      expect(resolved).toBe(socialCardAssetPath);

      const res = await Effect.runPromise(
        fetchSiteAsset(assets, new URL(ORIGIN), resolved ?? route, "GET"),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(expectedBytes);
    }
  });
});
