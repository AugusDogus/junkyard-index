import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect } from "effect";
import { z } from "zod";
import {
  BackupYardBrowserError,
  type BackupYardBrowser,
  type OpenBackupYardBrowser,
} from "./backup-yard-browser";
import type { fetchCrawlDocument } from "./crawl-traffic";
import {
  parseDdautoPublishedApp,
  parseDdautoSnapshot,
} from "./ddauto-glide-contract";
import { parseDdautoRows, DDAUTO_QUERY_BODY } from "./ddauto-parser";
import { IngestionProxy } from "./ingestion-proxy";
import {
  IPULLUPULL_MAX_RESPONSE_BYTES,
  readIPullUPullResponseText,
} from "./ipullupull-response-text";
import {
  BACKUP_OPEN_SECONDS,
  backupOpenCode,
  OpenedSchema,
} from "./kernel-yard-reader";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  DDAUTO_APP_ID,
  DDAUTO_APP_ORIGIN,
  DDAUTO_INVENTORY_URL,
  DDAUTO_OWNER_URL,
  DDAUTO_QUERY_URL,
  parseDdautoYard,
} from "./ddauto-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

export class DdautoProviderError extends Data.TaggedError(
  "DdautoProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return (
      "DD Auto " +
      this.operation +
      ": " +
      (this.cause instanceof Error
        ? this.cause.message
        : String(this.cause)
      ).replace(/\.$/, "") +
      ". No complete checkpoint accepted; previous inventory is preserved. Inspect the native table before retrying the start checkpoint."
    );
  }
}

const READ_TIMEOUT_MS = 20_000;
const PageResponseSchema = z.object({
  status: z.number().int().min(200).max(599),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

/** Posts from inside the page. Undecodable UTF-8 fails the read, and a body
 * past the limit is cut just after it, so the reader refuses it. */
const postCode = (url: string, body: string) => `
  return await page.evaluate(async ([url, body, timeoutMs, max]) => {
    const r = await fetch(url, { method: "POST", body,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs) });
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await r.arrayBuffer());
    const headers = {};
    for (const name of ["content-type", "content-range", "retry-after", "cf-ray"])
      if (r.headers.has(name)) headers[name] = r.headers.get(name);
    return { status: r.status, url: r.url, headers, body: text.slice(0, max + 1) };
  }, ${JSON.stringify([url, body, READ_TIMEOUT_MS, IPULLUPULL_MAX_RESPONSE_BYTES])});`;

/** A browser failure without the session's address, which Playwright's own
 * errors can hold. */
function browserFailure(cause: unknown) {
  if (cause instanceof BackupYardBrowserError) return cause;
  const [line = ""] = String(cause).split("\n");
  return new Error(line.replace(/wss?:\/\/\S+/gi, "[browser address]"));
}

/** Sends a request through the open Glide page, since Cloudflare refuses it
 * from anywhere else. */
const fromPage =
  (browser: BackupYardBrowser): typeof fetchCrawlDocument =>
  async (url, init) => {
    const result = await browser
      .run(postCode(url, String(init.body)), READ_TIMEOUT_MS / 1_000 + 5)
      .catch((cause: unknown) => {
        throw browserFailure(cause);
      });
    const page = PageResponseSchema.parse(result);
    const response = new Response(page.body, {
      status: page.status,
      headers: page.headers,
    });
    Object.defineProperty(response, "url", { value: page.url });
    return response;
  };

/** One hosted browser with the Glide app open. It is stopped when the scope
 * ends, however it ends. */
function glidePage(
  openBrowser: OpenBackupYardBrowser | null,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    if (openBrowser === null)
      return yield* new DdautoProviderError({
        operation: "hosted browser",
        cause:
          "TINYFISH_API_KEY is not set, and the Glide inventory opens only in a TinyFish browser",
      });
    const failed = (cause: unknown) =>
      new DdautoProviderError({
        operation: "hosted browser",
        cause: browserFailure(cause),
      });
    const browser = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => openBrowser(), catch: failed }),
      (opened) =>
        Effect.promise(() => opened.remove()).pipe(
          Effect.flatMap((stopped) =>
            stopped
              ? Effect.void
              : Effect.logWarning(
                  "TinyFish did not confirm that DD Auto's browser stopped; it ends by itself once unused for 5 minutes",
                ),
          ),
        ),
    );
    const page = yield* gate(
      Effect.tryPromise({
        try: async () =>
          OpenedSchema.parse(
            await browser.run(
              backupOpenCode(DDAUTO_INVENTORY_URL),
              BACKUP_OPEN_SECONDS + 10,
            ),
          ),
        catch: failed,
      }),
    );
    if (page.challenged || page.status !== 200)
      return yield* failed(
        page.challenged
          ? "the Cloudflare check on the Glide app did not clear"
          : "the Glide app answered HTTP " + page.status,
      );
    return fromPage(browser);
  });
}

function read(
  url: string,
  mime: string,
  operation: string,
  gate: ProviderRequestGate,
  send: {
    body?: string;
    proxy?: string;
    dispatch?: typeof fetchCrawlDocument;
  } = {},
) {
  const { body, proxy, dispatch } = send;
  return Effect.gen(function* () {
    return yield* fetchProviderBody({
      url,
      context: "DD Auto " + operation,
      method: body === undefined ? "GET" : "POST",
      body,
      proxy,
      dispatch,
      requestGate: gate,
      headers: {
        Accept: mime,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      retry: {
        timeoutMs: READ_TIMEOUT_MS,
        retryLimit: 0,
        retryNetworkErrors: false,
      },
      onResponse: (r) => {
        if (
          r.status !== 200 ||
          r.headers.has("content-range") ||
          (r.url && r.url !== url) ||
          r.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
            mime
        )
          throw new Error(
            "Expected complete HTTP200 " +
              mime +
              " from the verified endpoint, received " +
              r.status,
          );
      },
      read: (response, signal) =>
        readIPullUPullResponseText(response, "DD Auto " + operation, signal),
    });
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new DdautoProviderError({ operation, cause }),
    ),
  );
}
function parse<A>(operation: string, run: () => A) {
  return ingestionValidation({
    try: run,
    catch: (cause) => new DdautoProviderError({ operation, cause }),
  });
}
function snapshot(
  gate: ProviderRequestGate,
  dispatch: typeof fetchCrawlDocument,
) {
  return read(
    DDAUTO_APP_ORIGIN + "/api/container/playerFunctionCritical/getAppSnapshot",
    "application/json",
    "public schema",
    gate,
    { body: JSON.stringify({ appID: DDAUTO_APP_ID }), dispatch },
  ).pipe(
    Effect.flatMap((raw) =>
      parse("public schema", () => parseDdautoSnapshot(raw)),
    ),
  );
}

export function fetchDdautoCatalog(
  gate: ProviderRequestGate,
  openBrowser: OpenBackupYardBrowser | null,
) {
  return Effect.gen(function* () {
    const owner = yield* read(
      DDAUTO_OWNER_URL,
      "text/html",
      "physical owner",
      gate,
      { proxy: IngestionProxy.stickyFromEnv() },
    );
    const yard = yield* parse("physical owner", () => parseDdautoYard(owner));
    const dispatch = yield* glidePage(openBrowser, gate);
    const before = yield* snapshot(gate, dispatch);
    const published = yield* read(
      before.publishedUrl,
      "application/json",
      "published availability contract",
      gate,
    );
    yield* parse("published availability contract", () =>
      parseDdautoPublishedApp(published, before.publishedAt),
    );
    // Query the live Big Table. Glide's GCS baseline and the pre-migration
    // Firestore copy both omit later updates.
    const raw = yield* read(
      DDAUTO_QUERY_URL,
      "application/json",
      "current complete table",
      gate,
      { body: DDAUTO_QUERY_BODY, dispatch },
    );
    const catalog = yield* parse("current complete table", () =>
      parseDdautoRows(raw, before.colorColumn),
    );
    const after = yield* snapshot(gate, dispatch);
    if (before.signature !== after.signature)
      return yield* new DdautoProviderError({
        operation: "schema drift",
        cause:
          "Published app or field schema changed during the inventory read",
      });
    return { ...catalog, yard };
  }).pipe(Effect.scoped);
}
