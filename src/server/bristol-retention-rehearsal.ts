import { bristolIdentityReadback } from "./ingestion/bristol-blob-identity";
import type { get, put } from "@vercel/blob";
import {
  bristolReceiptName,
  type BristolReceipt,
} from "./ingestion/bristol-delivery-receipt";
import {
  bristolMirrorConfig,
  verifyBristolMirror,
} from "./ingestion/bristol-receipt-mirror";
import { fixedToken } from "./rewrite-observation-auth";
import { boundedBody } from "./rewrite-receipts/http";

export const rehearsalPath =
  "/api/internal/rewrite/bristol/v2/retention-rehearsal";
export const decemberRehearsalPath =
  "/api/internal/rewrite/bristol/v3/retention-rehearsal";
const rehearsals = {
  v2: { path: rehearsalPath, expires: Date.parse("2026-12-02T00:00:00Z") },
  v3: {
    path: decemberRehearsalPath,
    expires: Date.parse("2026-12-03T00:00:00Z"),
  },
} as const;
const id = "a9000000-0000-4000-8000-000000000001";
const samples: readonly BristolReceipt[] = [
  { kind: "plan", batches: [{ id, rows: 1, dispatches: 1 }] },
  { kind: "terminal", id, attempts: [201] },
];
const headers = {
  "cache-control": "private, no-store",
  "vercel-cdn-cache-control": "no-store",
  "cdn-cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

type Rehearsal = {
  verifier: string | undefined;
  production: boolean;
  now: () => number;
  identity: () => Promise<string>;
  config: () => {
    blobToken: string | undefined;
    origin: string | undefined;
    recoveryKey: string | undefined;
  };
  put: typeof put;
  get: typeof get;
  send: (url: URL, init: RequestInit) => Promise<Response>;
};

export async function rehearseBristolRetention(
  request: Request,
  io: Rehearsal,
  version: keyof typeof rehearsals = "v2",
) {
  const { path, expires } = rehearsals[version];
  let verifiedObjects = 0;
  const result = (status: number, result: string) =>
    Response.json(
      { result, verifiedObjects, noCredit: true },
      { status, headers },
    );
  const url = new URL(request.url);
  if (
    !io.production ||
    !fixedToken(request, io.verifier) ||
    url.pathname !== path
  )
    return result(404, "unavailable");
  if (
    request.method !== "POST" ||
    url.search ||
    (request.headers.has("content-length") &&
      request.headers.get("content-length") !== "0")
  )
    return result(400, "invalid-request");

  const checkTime = () => {
    const remaining = expires - io.now();
    if (remaining <= 0) throw Error("Rehearsal expired");
    return remaining;
  };
  const signal = () => AbortSignal.timeout(Math.min(5000, checkTime()));
  let failure = { status: 400, reason: "invalid-request" };
  try {
    checkTime();
    if (request.body) {
      const body = await boundedBody(request, 0);
      checkTime();
      if (!body) return result(400, "invalid-request");
    }
    failure = { status: 503, reason: "unverified-workload" };
    await io.identity();
    checkTime();
    failure = { status: 503, reason: "unconfigured" };
    const { blobToken, origin, recoveryKey } = io.config();
    if (!blobToken) return result(503, "unconfigured");
    const archive = bristolMirrorConfig(origin, recoveryKey);
    failure = { status: 502, reason: "incomplete" };
    for (const sample of samples) {
      const path = `rewrite/bristol-rehearsal/${version}/${bristolReceiptName(sample)}`;
      const bytes = Buffer.from(JSON.stringify(sample));
      const abortSignal = signal();
      const created = await io
        .put(path, bytes, {
          access: "private",
          token: blobToken,
          contentType: "application/json",
          addRandomSuffix: false,
          allowOverwrite: false,
          abortSignal,
        })
        .catch(() => null);
      checkTime();
      // A prior run or a lost PUT acknowledgement is resolved by fresh readback.
      if (created && created.pathname !== path)
        return result(502, "incomplete");
      const copy = await io.get(path, {
        access: "private",
        token: blobToken,
        useCache: false,
        headers: { "accept-encoding": "identity" },
        abortSignal: signal(),
      });
      checkTime();
      if (
        copy?.statusCode !== 200 ||
        copy.blob.pathname !== path ||
        copy.blob.size !== bytes.length ||
        !bristolIdentityReadback(copy.headers, copy.blob.etag, created?.etag)
      ) {
        await copy?.stream?.cancel();
        throw Error("Unexpected rehearsal source object");
      }
      const restored = await boundedBody(
        new Response(copy.stream),
        bytes.length,
      );
      if (!restored?.equals(bytes))
        throw Error("Rehearsal source bytes differ");
      checkTime();
      await verifyBristolMirror(
        archive,
        "rehearsal",
        path,
        restored,
        (url, init) => io.send(url, { ...init, signal: signal() }),
      );
      checkTime();
      verifiedObjects++;
    }
    return result(200, "verified");
  } catch {
    if (io.now() >= expires) return result(410, "expired");
    return result(failure.status, failure.reason);
  }
}
