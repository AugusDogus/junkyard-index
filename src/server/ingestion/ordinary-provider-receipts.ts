import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { BristolStep } from "./bristol-delivery-receipt";
import type { BrowserDocumentTrace } from "./ordinary-browser-observation";
import type { DocumentResponse } from "./document-transport";
import { observeNativeSocket } from "./native-socket-observation";

import {
  MAX_ORDINARY_PROVIDER_ATTEMPTS,
  MAX_ORDINARY_PROVIDER_BODY_BYTES,
  ordinaryProviderArchiveBytes,
  ordinaryProviderDigest as hash,
  ordinaryProviderDirectory,
  type OrdinaryProviderArchive,
} from "./ordinary-provider-archive";

type Witness = {
  target: string;
  method: "GET" | "POST";
  requestSha256: string;
  trace: BrowserDocumentTrace;
  body?: string;
  redirectTarget?: string;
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
    scope.attempts.length === MAX_ORDINARY_PROVIDER_ATTEMPTS ||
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
): Promise<Response> {
  const scope = observation.getStore();
  if (!scope) return send();
  const url = URL.parse(target);
  if (
    scope.invalid ||
    scope.attempts.length === MAX_ORDINARY_PROVIDER_ATTEMPTS ||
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
  const { result, trace } = observeNativeSocket(target, method, send);
  const attempt = {
    target,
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

/** Record the parser input after the provider's original bounded reader succeeds. */
export function retainProviderDocument(
  response: DocumentResponse,
  text: string,
  redirectTarget?: string,
) {
  const scope = observation.getStore();
  if (!scope || scope.invalid) return;
  const attempt = scope.responses.get(response);
  const slashRedirect =
    scope.source === "denton" &&
    attempt?.method === "GET" &&
    response.status === 301 &&
    !attempt.target.endsWith("/") &&
    redirectTarget === attempt.target + "/";
  if (
    !attempt ||
    attempt.body !== undefined ||
    (redirectTarget === undefined
      ? response.status < 200 || response.status > 299
      : !slashRedirect) ||
    response.redirected ||
    response.url !== attempt.target ||
    attempt.trace.status !== response.status
  ) {
    scope.invalid = true;
    return;
  }
  const size = Buffer.byteLength(text);
  if (
    (!slashRedirect && size === 0) ||
    scope.bytes + size > MAX_ORDINARY_PROVIDER_BODY_BYTES
  ) {
    scope.invalid = true;
    return;
  }
  scope.bytes += size;
  attempt.body = text;
  if (redirectTarget !== undefined) attempt.redirectTarget = redirectTarget;
  // Chromium delivery events can arrive after in-page fetch has drained its
  // reader. For a witnessed browser response the bounded reader closes custody.
  if (attempt.trace.browser) attempt.trace.finishedAt = Date.now();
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
    checkpoint.before === checkpoint.after
  )
    return null;
  const attempts: OrdinaryProviderArchive["attempts"] = [];
  let completed = 0;
  for (const {
    target,
    method,
    requestSha256,
    trace,
    body,
    redirectTarget,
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
          (status > 299 && redirectTarget === undefined) ||
          (source === "northwest" && trace.browser?.mimeType !== "text/html")))
    )
      return null;
    if (body !== undefined) completed++;
    attempts.push({
      target,
      method,
      requestSha256,
      sentAt,
      receivedAt: receivedAt ?? null,
      finishedAt: finishedAt ?? null,
      status: status ?? null,
      ...(trace.browser ? { browser: trace.browser } : {}),
      ...(redirectTarget === undefined ? {} : { redirectTarget }),
      document:
        body === undefined
          ? null
          : { text: body, bytes: Buffer.byteLength(body), sha256: hash(body) },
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
