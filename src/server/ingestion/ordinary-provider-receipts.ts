import { pontiacDetailId } from "./pontiac-receipt-target";
import { emptyGopullitPage } from "./gopullit-pages";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { BristolStep } from "./bristol-delivery-receipt";
import type { BrowserDocumentTrace } from "./ordinary-browser-observation";
import type { DocumentResponse } from "./document-transport";
import { observeNativeSocket } from "./native-socket-observation";
import { fetchCrawlDocument } from "./crawl-traffic";
import {
  ordinaryProviderCountsPage,
  ordinaryProviderTargetAllowed,
} from "./ordinary-provider-target";

import {
  ordinaryProviderLimits,
  ordinaryProviderArchiveBytes,
  ordinaryProviderDigest as hash,
  ordinaryProviderDirectory,
  type OrdinaryProviderArchive,
  type OrdinaryProviderUtf8,
} from "./ordinary-provider-archive";

type Witness = {
  target: string;
  yard?: string;
  method: "GET" | "POST";
  requestSha256: string;
  trace: BrowserDocumentTrace;
  missingDetail?: true;
  body?: { text: string; nativeUtf8?: OrdinaryProviderUtf8 };
};

export type OrdinaryCheckpoint = {
  before: string;
  after: string;
  pagesBefore: number;
  pagesAfter: number;
  snapshotSha256: string;
};

type Scope = {
  source: string;
  origin: string;
  invalid: boolean;
  bytes: number;
  attempts: Witness[];
  responses: WeakMap<DocumentResponse, Witness>;
};

const observation = new AsyncLocalStorage<Scope>();

export function ordinaryBrowserReceiptsEnabled() {
  return observation.getStore()?.source === "northwest";
}

export async function observeProviderBrowserDocument(
  target: string,
  start: ((url: string) => BrowserDocumentTrace) | undefined,
  send: () => Promise<DocumentResponse>,
) {
  const scope = observation.getStore();
  if (!scope || scope.source !== "northwest") return send();
  const url = URL.parse(target);
  if (
    scope.invalid ||
    !start ||
    scope.attempts.length === ordinaryProviderLimits(scope.source).attempts ||
    !url ||
    url.href !== target ||
    url.origin !== scope.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    scope.invalid = true;
    return send();
  }
  const attempt: Witness = {
    target,
    method: "GET",
    requestSha256: hash(""),
    trace: start(target),
  };
  scope.attempts.push(attempt);
  const response = await send();
  scope.responses.set(response, attempt);
  return response;
}

/** Observe the caller's original dispatch. The response still has one reader. */
export function observeProviderDocument(
  target: string,
  method: "GET" | "POST",
  requestBody: string | undefined,
  send: () => Promise<Response>,
  yard?: string,
): Promise<Response> {
  const scope = observation.getStore();
  if (!scope) return send();
  if (
    scope.invalid ||
    scope.attempts.length === ordinaryProviderLimits(scope.source).attempts ||
    !ordinaryProviderTargetAllowed(
      scope.source,
      scope.origin,
      target,
      method,
      Boolean(requestBody),
      yard,
    )
  ) {
    scope.invalid = true;
    return send();
  }
  const { result, trace } = observeNativeSocket(target, method, send);
  const attempt = {
    target,
    yard,
    method,
    requestSha256: hash(requestBody ?? ""),
    trace,
  };
  scope.attempts.push(attempt);
  return result.then((response) => {
    scope.responses.set(response, attempt);
    return response;
  });
}

/** Pontiac consumes only the 404 status for a donor that has disappeared. */
export function retainMissingPontiacDetail(response: Response) {
  const scope = observation.getStore();
  if (scope?.source !== "pontiac" || scope.invalid) return;
  const attempt = scope.responses.get(response);
  if (
    !attempt ||
    response.redirected ||
    response.url !== attempt.target ||
    response.status !== 404 ||
    attempt.trace.status !== 404 ||
    pontiacDetailId(attempt.target) === null
  ) {
    scope.invalid = true;
    return;
  }
  attempt.missingDetail = true;
}

/** Record the parser input after the provider's original bounded reader succeeds. */
export function retainProviderDocument(
  response: DocumentResponse,
  text: string,
  nativeUtf8?: OrdinaryProviderUtf8,
) {
  const scope = observation.getStore();
  if (!scope || scope.invalid) return;
  const attempt = scope.responses.get(response);
  if (
    !attempt ||
    attempt.body !== undefined ||
    response.status < 200 ||
    response.status > 299 ||
    response.redirected ||
    response.url !== attempt.target ||
    attempt.trace.status !== response.status
  ) {
    scope.invalid = true;
    return;
  }
  const size = nativeUtf8?.bytes ?? Buffer.byteLength(text);
  if (
    size === 0 ||
    scope.bytes + size > ordinaryProviderLimits(scope.source).bodyBytes
  ) {
    scope.invalid = true;
    return;
  }
  scope.bytes += size;
  attempt.body = { text, nativeUtf8 };
  // Chromium delivery events can arrive after in-page fetch has drained its
  // reader. For a witnessed browser response the bounded reader closes custody.
  if (attempt.trace.browser) attempt.trace.finishedAt = Date.now();
}

/** Reuse the ordinary supplier GET and the caller's existing complete UTF-8
 * reader. The archive sees bytes only after that reader verified its bounds. */
export function fetchObservedProviderDocument(
  url: string,
  init: RequestInit,
  yard: string,
) {
  return observeProviderDocument(
    url,
    "GET",
    undefined,
    () => fetchCrawlDocument(url, init, yard),
    yard,
  );
}

export function verifiedProviderUtf8(response: Response) {
  const scope = observation.getStore();
  if (!scope || scope.invalid) return undefined;
  return (bytes: Uint8Array, text: string) => {
    // The caller has already verified strict UTF-8. Retain the consumed
    // representation and the only bytes that UTF-8 decoding can strip.
    retainProviderDocument(response, text, {
      bytes: bytes.length,
      sha256: hash(bytes),
      bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    });
  };
}

function archive(
  source: string,
  step: BristolStep,
  checkpoint: OrdinaryCheckpoint,
  scope: Scope,
): OrdinaryProviderArchive | null {
  if (
    scope.invalid ||
    checkpoint.pagesAfter < checkpoint.pagesBefore ||
    (checkpoint.before === checkpoint.after &&
      !(
        source === "gopullit" &&
        checkpoint.pagesBefore === checkpoint.pagesAfter &&
        scope.attempts.some((a) => a.body && emptyGopullitPage(a.body.text))
      ))
  )
    return null;
  const attempts: OrdinaryProviderArchive["attempts"] = [];
  let completed = 0;
  for (const {
    target,
    yard,
    method,
    requestSha256,
    trace,
    missingDetail,
    body,
  } of scope.attempts) {
    const { sends, sentAt, receivedAt, finishedAt, status } = trace;
    if (sends === 0 && body === undefined) continue;
    if (
      sends !== 1 ||
      sentAt === undefined ||
      (receivedAt !== undefined && receivedAt < sentAt) ||
      (finishedAt !== undefined &&
        (receivedAt === undefined || finishedAt < receivedAt)) ||
      (body !== undefined &&
        (receivedAt === undefined ||
          finishedAt === undefined ||
          status === undefined ||
          status < 200 ||
          status > 299 ||
          (source === "northwest" && trace.browser?.mimeType !== "text/html")))
    )
      return null;
    if (
      missingDetail ||
      (body !== undefined &&
        ordinaryProviderCountsPage(source, target, method, body.text))
    )
      completed++;
    attempts.push({
      target,
      ...(yard ? { yard } : {}),
      method,
      requestSha256,
      sentAt,
      receivedAt: receivedAt ?? null,
      finishedAt: finishedAt ?? null,
      status: status ?? null,
      ...(missingDetail ? { missingDetail } : {}),
      ...(trace.browser ? { browser: trace.browser } : {}),
      document:
        body === undefined
          ? null
          : {
              text: body.text,
              bytes: Buffer.byteLength(body.text),
              sha256: hash(body.text),
              ...(body.nativeUtf8 ? { nativeUtf8: body.nativeUtf8 } : {}),
            },
    });
  }
  if (completed !== checkpoint.pagesAfter - checkpoint.pagesBefore) return null;
  return {
    version: 1,
    encoding: "parser-input-utf8",
    source,
    step,
    checkpoint: {
      beforeSha256: hash(checkpoint.before),
      afterSha256: hash(checkpoint.after),
      pagesBefore: checkpoint.pagesBefore,
      pagesAfter: checkpoint.pagesAfter,
      snapshotSha256: checkpoint.snapshotSha256,
    },
    attempts,
  };
}

export function collectProviderReceipts(
  source: string,
  origin: string,
  step: BristolStep,
  write: (path: string, bytes: Buffer) => Promise<void>,
) {
  const scope: Scope = {
    source,
    origin,
    bytes: 0,
    invalid: false,
    attempts: [],
    responses: new WeakMap(),
  };
  return {
    run: <T>(work: () => Promise<T>) => observation.run(scope, work),
    async checkpoint(checkpoint: OrdinaryCheckpoint) {
      const result = archive(source, step, checkpoint, scope);
      if (!result) return;
      const raw = ordinaryProviderArchiveBytes(result);
      const path =
        ordinaryProviderDirectory(
          source,
          step.runId,
          checkpoint.pagesBefore,
          checkpoint.pagesAfter,
        ) + `${hash(raw)}-${randomUUID()}.json.gz`;
      await write(path, gzipSync(raw));
    },
  };
}
