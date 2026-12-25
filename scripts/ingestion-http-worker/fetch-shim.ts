import { AsyncLocalStorage } from "node:async_hooks";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_DIAGNOSTIC_STATUSES = new Set([302, 307, 403, 429]);

export const UPSTREAM_CF_RAY_HEADER = "x-ingestion-upstream-cf-ray";

export interface WorkerFetchDiagnostics {
  lastCfRay: string | null;
  lastBlockedCfRay: string | null;
}

const fetchDiagnosticsStorage = new AsyncLocalStorage<WorkerFetchDiagnostics>();

export function runWithWorkerFetchDiagnostics<T>(
  fn: (diagnostics: WorkerFetchDiagnostics) => Promise<T>,
): Promise<T> {
  const diagnostics: WorkerFetchDiagnostics = {
    lastCfRay: null,
    lastBlockedCfRay: null,
  };
  return fetchDiagnosticsStorage.run(diagnostics, () => fn(diagnostics));
}

export function observedUpstreamCfRay(
  diagnostics: WorkerFetchDiagnostics,
): string | null {
  return diagnostics.lastBlockedCfRay ?? diagnostics.lastCfRay;
}

function recordResponseCfRay(response: Response): void {
  const store = fetchDiagnosticsStorage.getStore();
  if (!store) return;
  const cfRay = response.headers.get("cf-ray")?.trim();
  if (!cfRay) return;
  store.lastCfRay = cfRay;
  if (BLOCKED_DIAGNOSTIC_STATUSES.has(response.status) || response.status >= 500) {
    store.lastBlockedCfRay = cfRay;
  }
}

export type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

export function wrapWorkerFetch(baseFetch: FetchLike): FetchLike {
  return async (input, init): Promise<Response> => {
    const requestedRedirect =
      init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (requestedRedirect !== "error") {
      const response = await baseFetch(input, init);
      recordResponseCfRay(response);
      return response;
    }

    const nextInit: RequestInit = { ...init, redirect: "manual" };
    const nextInput =
      input instanceof Request && init?.redirect === undefined
        ? new Request(input, { redirect: "manual" })
        : input;

    const response = await baseFetch(nextInput, nextInit);
    recordResponseCfRay(response);
    if (
      REDIRECT_STATUSES.has(response.status) ||
      response.type === "opaqueredirect"
    ) {
      const cfRay = response.headers.get("cf-ray")?.trim();
      await response.body?.cancel().catch(() => {});
      throw new TypeError(
        `Unexpected redirect (HTTP ${response.status}${cfRay ? `, cf-ray=${cfRay}` : ""}) while redirect mode is set to error.`,
      );
    }
    return response;
  };
}

let installed = false;

export function installWorkerFetchShim(): void {
  if (installed) return;
  installed = true;
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(wrapWorkerFetch(original), original);
}
