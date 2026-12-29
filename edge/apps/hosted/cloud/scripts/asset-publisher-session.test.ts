import { expect, test } from "bun:test";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { assetPublisherSession } from "./asset-publisher-session.ts";

const account = "2eb48085dd191ee2016d4a0d28498a68";
const bucket = "fixture-release-assets";

test("verifies the account token and signs object requests with a 15-minute R2 session", async () => {
  const calls: Array<{ method: string; path: string; authorization: string | null }> = [];
  let grant = "";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push({
        method: request.method,
        path,
        authorization: request.headers.get("authorization"),
      });

      if (path.endsWith("/verify"))
        return Response.json({ success: true, result: { id: "fixture-parent", status: "active" } });
      grant = await request.text();

      return Response.json({
        success: true,
        result: {
          accessKeyId: "fixture-key",
          secretAccessKey: "fixture-secret",
          sessionToken: "fixture-session",
        },
      });
    },
  });

  try {
    const s3 = await Effect.runPromise(
      assetPublisherSession(account, bucket).pipe(
        Effect.provide(fromApiToken({ apiToken: "fixture-token", apiBaseUrl: server.url.origin })),
        Effect.provide(FetchHttpClient.layer),
      ),
    );

    expect(calls).toEqual([
      {
        method: "GET",
        path: "/accounts/" + account + "/tokens/verify",
        authorization: "Bearer fixture-token",
      },
      {
        method: "POST",
        path: "/accounts/" + account + "/r2/temp-access-credentials",
        authorization: "Bearer fixture-token",
      },
    ]);
    expect(JSON.parse(grant)).toEqual({
      bucket,
      parentAccessKeyId: "fixture-parent",
      permission: "object-read-write",
      prefixes: ["v1/assets/", "v1/_astro/"],
      ttlSeconds: 900,
    });

    const signed = new URL(
      s3.presign("v1/assets/search-Ab12Cd34.js", { method: "PUT", expiresIn: 60 }),
    );

    expect(signed.searchParams.get("X-Amz-Security-Token")).toBe("fixture-session");
    expect(signed.searchParams.get("X-Amz-Credential")?.split("/")[0]).toBe("fixture-key");
    expect(signed.toString()).not.toContain("fixture-token");
  } finally {
    await server.stop(true);
  }
});

test("stops on a denied R2 session without issuing another grant", async () => {
  let grants = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "GET")
        return Response.json({ success: true, result: { id: "fixture-parent", status: "active" } });
      grants++;

      return Response.json(
        { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
        { status: 403 },
      );
    },
  });

  try {
    const result = await Effect.runPromiseExit(
      assetPublisherSession(account, bucket).pipe(
        Effect.provide(fromApiToken({ apiToken: "fixture-token", apiBaseUrl: server.url.origin })),
        Effect.provide(FetchHttpClient.layer),
      ),
    );

    expect(result._tag).toBe("Failure");
    expect(grants).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("limits a snapshot session to snapshots and the home page's yard list", async () => {
  let grant = "";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/verify"))
        return Response.json({ success: true, result: { id: "fixture-parent", status: "active" } });
      grant = await request.text();

      return Response.json({
        success: true,
        result: {
          accessKeyId: "fixture-key",
          secretAccessKey: "fixture-secret",
          sessionToken: "fixture-session",
        },
      });
    },
  });

  try {
    await Effect.runPromise(
      assetPublisherSession(account, bucket, "snapshots").pipe(
        Effect.provide(fromApiToken({ apiToken: "fixture-token", apiBaseUrl: server.url.origin })),
        Effect.provide(FetchHttpClient.layer),
      ),
    );

    expect(JSON.parse(grant)).toEqual({
      bucket,
      parentAccessKeyId: "fixture-parent",
      permission: "object-read-write",
      prefixes: ["yard-snapshots/", "site-snapshots/", "v1/_astro/"],
      ttlSeconds: 900,
    });
  } finally {
    await server.stop(true);
  }
});
