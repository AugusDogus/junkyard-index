const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

export function wrapWorkerFetch(baseFetch: FetchLike): FetchLike {
  return async (input, init): Promise<Response> => {
    const requestedRedirect =
      init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (requestedRedirect !== "error") {
      return baseFetch(input, init);
    }

    const nextInit: RequestInit = { ...init, redirect: "manual" };
    const nextInput =
      input instanceof Request && init?.redirect === undefined
        ? new Request(input, { redirect: "manual" })
        : input;

    const response = await baseFetch(nextInput, nextInit);
    if (
      REDIRECT_STATUSES.has(response.status) ||
      response.type === "opaqueredirect"
    ) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError(
        `Unexpected redirect (HTTP ${response.status}) while redirect mode is set to error.`,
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
