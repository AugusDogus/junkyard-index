import type { BrowserDocumentTrace } from "./ordinary-browser-observation";
import {
  observeProviderBrowserDocument,
  ordinaryBrowserReceiptsEnabled,
} from "./ordinary-provider-receipts";
import type { Hyperbrowser } from "@hyperbrowser/sdk";
import {
  Effect,
  ExecutionStrategy,
  Exit,
  Scope,
  SynchronizedRef,
} from "effect";
import {
  BROWSER_PROVIDERS,
  type BrowserProvider,
  type BrowserSource,
} from "./browser-providers";
import { fetchCrawlDocument, type RefusalRetry } from "./crawl-traffic";
import { BrowserSessionError } from "./errors";
import {
  HYPERBROWSER_SESSION_TIMEOUT_MINUTES,
  HyperbrowserSessions,
  type HyperbrowserSource,
} from "./hyperbrowser-sessions";
import { IPULLUPULL_MAX_RESPONSE_BYTES } from "./ipullupull-response-text";
import {
  KERNEL_SESSION_TIMEOUT_SECONDS,
  KernelKeyMissing,
  KernelSessions,
  type KernelSource,
} from "./kernel-sessions";
import {
  KernelBudgetSpent,
  KernelLedgerUnreadable,
  KernelUsage,
  type KernelUsageBacking,
  type MeteredKernelSource,
} from "./kernel-usage";
import {
  ProviderCapacityDeferred,
  type ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { recordCapturedPage } from "./page-recorder";

/** The part of a fetch Response that native HTML clients validate. Clients
 * keep owning status, redirect, URL, MIME, range and body checks. */
export interface DocumentResponse {
  readonly status: number;
  readonly url: string;
  readonly redirected: boolean;
  readonly headers: Headers;
  readonly body: Response["body"];
}

export interface DocumentRequestInit {
  readonly signal: AbortSignal;
  readonly headers: Readonly<Record<string, string>>;
}

/** One unredirected GET for one HTML document. */
export type DocumentTransport = (
  url: string,
  init: DocumentRequestInit,
) => Promise<DocumentResponse>;

/** `navigation` loads every document as a top-level page load. `fetch` loads
 * the first document on an origin by navigation, then uses same-origin
 * in-page fetch for later documents on that origin. `{ fetchAfter }` is
 * `fetch` that, on a new origin, first navigates to the `fetchAfter` URL on
 * that origin and then reads every document, the first included, by in-page
 * fetch. Use it with a URL that is cheap to load and never reaches the site,
 * such as Cloudflare's edge-only `/cdn-cgi/trace`, when a site caches pages
 * per Accept header, so a navigation's browser Accept would miss the cache
 * the in-page reads share. */
export type BrowserDocumentMode =
  | "navigation"
  | "fetch"
  | { readonly fetchAfter: string | ((origin: string) => string) };

interface BrowserNavigationRequest {
  redirectedFrom(): BrowserNavigationRequest | null;
  response(): Promise<BrowserNavigationResponse | null>;
}

interface BrowserNavigationResponse {
  status(): number;
  url(): string;
  headersArray(): Promise<{ name: string; value: string }[]>;
  body(): Promise<Buffer>;
  request(): BrowserNavigationRequest;
}

export interface InPageRequest {
  readonly url: string;
  readonly accept: string;
  readonly timeoutMs: number;
  readonly maximumBytes: number;
  /** Global property holding this read's AbortController while it runs, so
   * `abortInPage` can end it when the client's request ends first. */
  readonly abortKey: string;
}

export interface InPageDocument {
  readonly status: number;
  readonly url: string;
  readonly redirected: boolean;
  readonly headers: [string, string][];
  /** Base64 of the exact body bytes, so clients keep their UTF-8 check. */
  readonly body: string | null;
}

/** The Playwright page surface the browser transport uses. */
export interface BrowserDocumentPage {
  ordinaryReceipt?: (url: string) => BrowserDocumentTrace;
  url(): string;
  goto(
    url: string,
    options: { waitUntil: "domcontentloaded"; timeout: number },
  ): Promise<BrowserNavigationResponse | null>;
  evaluate(
    run: (request: InPageRequest) => Promise<InPageDocument>,
    request: InPageRequest,
  ): Promise<InPageDocument>;
  /** Runs `run` in the page to end the in-page read registered under `key`. */
  cancel(run: (key: string) => void, key: string): Promise<void>;
}

/** How long a browser navigation or in-page fetch may take before the
 * browser fails it, unless the transport is given its own timeout. A client
 * whose own deadline is shorter keeps owning how a slow document is
 * classified. */
export const BROWSER_REQUEST_TIMEOUT_MS = 30_000;
// Past every client's own limit, so each client's bounded reader still refuses
// an oversized document; this only keeps the page from buffering without end.
const IN_PAGE_MAX_BYTES = IPULLUPULL_MAX_RESPONSE_BYTES + 1;
const CDP_CONNECT_TIMEOUT_MS = 45_000;

const native: DocumentTransport = (url, init) =>
  fetch(url, {
    method: "GET",
    redirect: "manual",
    signal: init.signal,
    headers: { ...init.headers },
  });

/** One unredirected GET routed through a per-request HTTP proxy when `proxyUrl`
 * is set; falls back to direct `fetchCrawlDocument` when unset. */
function proxied(
  proxyUrl?: string,
  retryRefusal?: RefusalRetry,
): DocumentTransport {
  const trimmed = proxyUrl?.trim() || undefined;
  return (url, init) =>
    fetchCrawlDocument(
      url,
      {
        method: "GET",
        redirect: "manual",
        signal: init.signal,
        headers: { ...init.headers },
      },
      undefined,
      trimmed,
      retryRefusal,
    );
}

/** `proxied(proxyUrl)` as a `LazyDocumentTransport`: no browser lease and no
 * remote browser session. */
function proxiedLazy(
  proxyUrl?: string,
  retryRefusal?: RefusalRetry,
): LazyDocumentTransport {
  const transport = proxied(proxyUrl, retryRefusal);
  return {
    lease: Effect.void,
    open: Effect.succeed(transport),
  };
}

function abortable<A>(signal: AbortSignal, run: () => Promise<A>): Promise<A> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<A>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Copies the bytes into a stream a fetch Response body can hold. */
function bodyStream(bytes: Uint8Array): NonNullable<Response["body"]> {
  const copy = new Uint8Array(bytes);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
}

/** Playwright joins repeated headers with newlines; keep them separate. */
async function navigationHeaders(
  response: BrowserNavigationResponse | null,
): Promise<Headers> {
  const headers = new Headers();
  for (const { name, value } of (await response?.headersArray()) ?? [])
    headers.append(name, value);
  return headers;
}

/** CDP evicts a navigation's response body when the page starts another
 * navigation or reloads before `response.body()` runs (for example, an inline
 * script interstitial on HTTP 429). */
function isEvictedNavigationBodyError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return (
    message.includes("No resource with given identifier found") ||
    message.includes("No data found for resource with given identifier")
  );
}

/** Report a redirected navigation as its first hop, as a manual-redirect
 * fetch would, so the client's status check refuses it. */
async function navigationDocument(
  response: BrowserNavigationResponse,
  requestedUrl?: string,
): Promise<DocumentResponse> {
  let first = response.request();
  for (
    let previous = first.redirectedFrom();
    previous;
    previous = previous.redirectedFrom()
  )
    first = previous;
  if (first !== response.request()) {
    const hop = await first.response();
    const hopHeaders = await navigationHeaders(hop);
    recordCapturedPage({ transport: "browser", url: requestedUrl ?? response.url(), finalUrl: response.url(), status: hop?.status() ?? 0, headers: hopHeaders, body: null });
    return {
      status: hop?.status() ?? 0,
      url: response.url(),
      redirected: true,
      headers: hopHeaders,
      body: null,
    };
  }
  const status = response.status();
  const headers = await navigationHeaders(response);
  let rawBytes: Uint8Array | null = null;
  let body: Response["body"];
  try {
    rawBytes = await response.body();
    body = bodyStream(rawBytes);
  } catch (cause) {
    if (!isEvictedNavigationBodyError(cause)) throw cause;
    if (status !== 200) {
      // Preserve the real HTTP status and headers so clients classify
      // refusals (403/429/5xx) truthfully instead of failing with an opaque
      // CDP protocol error when an error page self-navigates.
      body = null;
    } else {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Browser navigation to ${response.url()} returned HTTP 200, but Chromium evicted its response body before capture (${detail}); the page likely started a client-side navigation during load. No partial or browser-repaired HTML was substituted.`,
        { cause },
      );
    }
  }
  recordCapturedPage({ transport: "browser", url: requestedUrl ?? response.url(), finalUrl: response.url(), status, headers, body: rawBytes });
  return {
    status,
    url: response.url(),
    redirected: false,
    headers,
    body,
  };
}

// Serialized into the page. It must not reference module scope.
async function fetchInPage(request: InPageRequest): Promise<InPageDocument> {
  // Registered before the first await, so a cancel sent after this read
  // started always finds it.
  const controller = new AbortController();
  Reflect.set(globalThis, request.abortKey, controller);
  try {
    const response = await fetch(request.url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: request.accept },
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(request.timeoutMs),
      ]),
    });
    const headers: [string, string][] = [];
    response.headers.forEach((value, name) => headers.push([name, value]));
    let body: string | null = null;
    const reader =
      response.type === "opaqueredirect"
        ? undefined
        : response.body?.getReader();
    if (reader) {
      let binary = "";
      let bytes = 0;
      try {
        while (bytes < request.maximumBytes) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const kept = chunk.value.subarray(0, request.maximumBytes - bytes);
          bytes += kept.byteLength;
          for (let start = 0; start < kept.length; start += 8192)
            binary += String.fromCharCode(
              ...kept.subarray(start, start + 8192),
            );
        }
      } finally {
        await reader.cancel();
      }
      body = btoa(binary);
    }
    return {
      status: response.status,
      url: response.url,
      redirected: response.redirected,
      headers,
      body,
    };
  } finally {
    Reflect.deleteProperty(globalThis, request.abortKey);
  }
}

// Serialized into the page. It must not reference module scope.
function abortInPage(key: string): void {
  const controller: unknown = Reflect.get(globalThis, key);
  if (controller instanceof AbortController) controller.abort();
}

/** Reads `request` by in-page fetch. When `signal` aborts first, the in-page
 * fetch is aborted too, so the browser does not keep the request open at the
 * origin until its own timeout while the client already sends it again. */
async function readInPage(
  page: BrowserDocumentPage,
  request: Omit<InPageRequest, "abortKey">,
  signal: AbortSignal,
): Promise<InPageDocument> {
  if (signal.aborted) throw signal.reason;
  const abortKey = "junkyardInPageRead:" + crypto.randomUUID();
  // Best effort: a cancel that fails means the page or its session is gone,
  // which ends the in-page fetch as well; otherwise its own timeout ends it.
  const cancel = () => {
    page.cancel(abortInPage, abortKey).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await page.evaluate(fetchInPage, { ...request, abortKey });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Request headers other than Accept are left to the browser, which owns
 * cookies, user agent and compression for the session. */
function browser(
  page: BrowserDocumentPage,
  mode: BrowserDocumentMode,
  requestTimeoutMs = BROWSER_REQUEST_TIMEOUT_MS,
): DocumentTransport {
  const read: DocumentTransport = (url, init) =>
    abortable(init.signal, async () => {
      const target = new URL(url).origin;
      if (
        typeof mode === "object" &&
        URL.parse(page.url())?.origin !== target
      ) {
        const landing =
          typeof mode.fetchAfter === "function"
            ? mode.fetchAfter(target)
            : mode.fetchAfter;
        if (new URL(landing).origin !== target)
          throw new Error(
            `Browser landing ${landing} is not on ${target}, so ${url} could not be read by in-page fetch; nothing was requested. Use a landing URL on the documents' origin.`,
          );
        // The landing's own status does not matter: the document read that
        // follows carries any refusal to the client.
        await page.goto(landing, {
          waitUntil: "domcontentloaded",
          timeout: requestTimeoutMs,
        });
      }
      const current = URL.parse(page.url())?.origin;
      if (mode !== "navigation" && current === target) {
        const document = await readInPage(
          page,
          {
            url,
            accept: init.headers["Accept"] ?? "text/html",
            timeoutMs: requestTimeoutMs,
            maximumBytes: IN_PAGE_MAX_BYTES,
          },
          init.signal,
        );
        const rawBytes = document.body === null ? null : Buffer.from(document.body, "base64");
        const docHeaders = new Headers(document.headers);
        recordCapturedPage({ transport: "browser", url, finalUrl: document.url || url, status: document.status, headers: docHeaders, body: rawBytes });
        return {
          status: document.status,
          url: document.url,
          redirected: document.redirected,
          headers: docHeaders,
          body: rawBytes === null ? null : bodyStream(rawBytes),
        };
      }
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: requestTimeoutMs,
      });
      if (!response)
        throw new Error(
          `Browser navigation to ${url} returned no document response; the page did not load a new document.`,
        );
      return navigationDocument(response, url);
    });
  return (url, init) =>
    observeProviderBrowserDocument(url, page.ordinaryReceipt, () =>
      read(url, init),
    );
}

/** Why a browser transport has no session: the session lease or the plan's
 * concurrent sessions are busy (the chunk is deferred), or opening failed. */
export type BrowserOpenError =
  | BrowserSessionError
  | ProviderTurnDeferred
  | ProviderCapacityDeferred;

/** A transport that a connector resolves at each request site. A browser
 * transport takes its session lease, then opens its session, on first use. */
export interface LazyDocumentTransport {
  /** Takes the session lease without opening a session; later calls are
   * free. A connector that requests inside shared host turns takes it before
   * its first turn, so no turn holder waits for the lease. */
  readonly lease: Effect.Effect<void, BrowserOpenError>;
  /** The transport, taking the lease and opening the session on first use. */
  readonly open: Effect.Effect<DocumentTransport, BrowserOpenError>;
}

/** A connected session page and how to disconnect from it. */
export interface BrowserConnection {
  readonly page: BrowserDocumentPage;
  close(): Promise<void>;
}

/** A started remote session: its id and the CDP endpoint to connect to. */
export interface BrowserSessionHandle {
  readonly id: string;
  readonly wsEndpoint: string;
}

/** The remote browser calls that start and stop a session, for sources that
 * connect to it and drive its page themselves. */
export interface BrowserSessionLifecycle {
  /** Whose account the sessions are billed to, which decides how a refused
   * create is classified. */
  readonly provider: BrowserProvider;
  /** Holds a place among the account's concurrent sessions for the enclosing
   * scope, without starting a session. */
  readonly lease: Effect.Effect<
    void,
    ProviderTurnDeferred | BrowserSessionError,
    Scope.Scope
  >;
  /** Starts one billed remote session. */
  create(): Promise<BrowserSessionHandle>;
  /** Ends billing for a session. */
  stop(id: string): Promise<unknown>;
}

/** The remote browser calls behind one session, replaceable in tests. */
export interface BrowserSessions extends BrowserSessionLifecycle {
  /** Connects to a session and returns its prepared page. */
  connect(wsEndpoint: string): Promise<BrowserConnection>;
}

/** The Playwright routing surface `preparePage` uses. */
export interface BrowserRoute {
  request(): {
    resourceType(): string;
    url(): string;
    isNavigationRequest(): boolean;
    frame(): { parentFrame(): unknown };
  };
  abort(): Promise<void>;
  continue(): Promise<void>;
}

/** The Playwright page surface `preparePage` wraps: one `evaluate` runs both
 * of the transport's serialized in-page functions. */
export interface BrowserRoutablePage {
  url(): string;
  goto: BrowserDocumentPage["goto"];
  evaluate(
    run: (request: InPageRequest) => Promise<InPageDocument>,
    request: InPageRequest,
  ): Promise<InPageDocument>;
  evaluate(run: (key: string) => void, key: string): Promise<void>;
  route(
    url: string,
    handler: (route: BrowserRoute) => Promise<void>,
  ): Promise<void>;
}

/** What a session page loads besides the transport's own documents.
 * `page`: the page's scripts, stylesheets and the requests they make, so it
 * behaves as in a normal browser; images, media and fonts are aborted.
 * `none`: nothing but Cloudflare's `/cdn-cgi/` resources, which its edge
 * serves without reaching the site, so every request that reaches the site is
 * a document the client reads inside its gate and host slot. */
export type BrowserSubresources = "page" | "none";

// Rendering-only subresources, which would otherwise load outside the client
// gate and host slot.
const RENDERING_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  "image",
  "media",
  "font",
]);

const normalized = (url: string) => URL.parse(url)?.href ?? url;

/**
 * Routes every request of the page and returns the page the transport uses.
 * Playwright disables the browser HTTP cache while routing is on, so every
 * document request reaches the site as a native fetch would, and a closing
 * check never reads a cached copy of the page it compares against. With
 * `none`, a request loads only if it is a main-frame navigation, the in-page
 * fetch the returned page is sending for a document, or a Cloudflare
 * `/cdn-cgi/` resource.
 */
async function preparePage(
  page: BrowserRoutablePage,
  subresources: BrowserSubresources,
): Promise<BrowserDocumentPage> {
  // URLs the transport is reading by in-page fetch right now.
  const reading = new Set<string>();
  const loads = (request: ReturnType<BrowserRoute["request"]>) => {
    switch (subresources) {
      case "page":
        return !RENDERING_RESOURCE_TYPES.has(request.resourceType());
      case "none":
        return (
          (request.isNavigationRequest() &&
            request.frame().parentFrame() === null) ||
          (request.resourceType() === "fetch" &&
            reading.has(normalized(request.url()))) ||
          URL.parse(request.url())?.pathname.startsWith("/cdn-cgi/") === true
        );
    }
  };
  await page.route("**/*", (route) =>
    loads(route.request()) ? route.continue() : route.abort(),
  );
  return {
    url: () => page.url(),
    goto: (url, options) => page.goto(url, options),
    evaluate: async (run, request) => {
      const url = normalized(request.url);
      reading.add(url);
      try {
        return await page.evaluate(run, request);
      } finally {
        reading.delete(url);
      }
    },
    cancel: (run, key) => page.evaluate(run, key),
  };
}

/** `source`'s Hyperbrowser sessions, under the cross-source session lease,
 * with stealth and accepted cookies only: no proxy and no CAPTCHA solving.
 * Their pages load `subresources` besides the transport's documents. The SDK
 * client, which refuses a missing key, is built by the first session create,
 * so a chunk that opens no session never needs the key. */
function hyperbrowser(
  apiKey: string,
  source: HyperbrowserSource,
  subresources: BrowserSubresources,
): BrowserSessions {
  return {
    ...hyperbrowserLifecycle(apiKey, source),
    connect: (wsEndpoint) => connectPage(wsEndpoint, subresources, null),
  };
}

function hyperbrowserLifecycle(
  apiKey: string,
  source: HyperbrowserSource,
): BrowserSessionLifecycle {
  let built: Hyperbrowser | undefined;
  const client = async () => {
    if (!built) {
      const { Hyperbrowser: HyperbrowserClient } = await import(
        "@hyperbrowser/sdk"
      );
      built = new HyperbrowserClient({ apiKey });
    }
    return built;
  };
  return {
    provider: "hyperbrowser",
    lease: HyperbrowserSessions.lease(source),
    create: async () =>
      HyperbrowserSessions.create(await client(), {
        useStealth: true,
        useProxy: false,
        solveCaptchas: false,
        acceptCookies: true,
        region: "us-west",
      }),
    stop: async (id) => (await client()).sessions.stop(id),
  };
}

/** `source`'s Kernel browsers, under the Kernel session lease: CAPTCHA
 * solver, headless with direct egress unless the source's
 * `KernelSessions.browserProfile` differs. Their pages load `subresources`
 * besides the transport's documents. Without `apiKey` every
 * create fails with `KernelKeyMissing` and no request is sent, so a source
 * configured for Kernel fails closed instead of falling back. */
function kernel(
  apiKey: string | undefined,
  source: KernelSource,
  subresources: BrowserSubresources,
): BrowserSessions {
  return {
    ...kernelLifecycle(apiKey, source),
    connect: (wsEndpoint) =>
      connectPage(wsEndpoint, subresources, KernelSessions.userAgent(source)),
  };
}

function kernelLifecycle(
  apiKey: string | undefined,
  source: KernelSource,
): BrowserSessionLifecycle {
  const key = () => {
    if (apiKey === undefined || apiKey === "")
      throw new KernelKeyMissing({ source });
    return apiKey;
  };
  return {
    provider: "kernel",
    lease: KernelSessions.lease(source),
    create: async () =>
      KernelSessions.create(key(), KernelSessions.browserProfile(source)),
    stop: async (id) => KernelSessions.stop(key(), id),
  };
}

/** Connects to a session's page. A non-null `userAgent` replaces the
 * browser's own for every request the page sends. */
async function connectPage(
  wsEndpoint: string,
  subresources: BrowserSubresources,
  userAgent: string | null,
): Promise<BrowserConnection> {
  const { chromium } = await import("playwright-core");
  const connected = await chromium.connectOverCDP(wsEndpoint, {
    timeout: CDP_CONNECT_TIMEOUT_MS,
  });
  try {
    const context = connected.contexts()[0] ?? (await connected.newContext());
    const page = context.pages()[0] ?? (await context.newPage());
    if (userAgent !== null)
      await (
        await context.newCDPSession(page)
      ).send("Network.setUserAgentOverride", { userAgent });
    const { observeCrawlPage } = await import("./crawl-browser-observer");
    await observeCrawlPage(page);
    const prepared = await preparePage(page, subresources);
    if (ordinaryBrowserReceiptsEnabled()) {
      try {
        const { observeOrdinaryBrowserPage } = await import(
          "./ordinary-browser-observation"
        );
        prepared.ordinaryReceipt = await observeOrdinaryBrowserPage(page);
      } catch {
        console.error(
          "Northwest browser evidence could not attach. The ordinary crawl will continue without a replay archive.",
        );
      }
    }
    return {
      page: prepared,
      close: () => connected.close(),
    };
  } catch (cause) {
    await connected.close().catch(() => undefined);
    throw cause;
  }
}

/** The API keys a browser provider's sessions need; the ingestion `Config`
 * carries them. */
export interface BrowserProviderKeys {
  readonly hyperbrowserApiKey: string;
  readonly kernelApiKey: string | undefined;
}

/** `provider`'s sessions for `source`. */
function providerSessions(
  provider: BrowserProvider,
  keys: BrowserProviderKeys,
  source: HyperbrowserSource & KernelSource,
  subresources: BrowserSubresources,
): BrowserSessions {
  switch (provider) {
    case "hyperbrowser":
      return hyperbrowser(keys.hyperbrowserApiKey, source, subresources);
    case "kernel":
      return kernel(keys.kernelApiKey, source, subresources);
  }
}

/** `source`'s session lifecycle from the provider `BROWSER_PROVIDERS`
 * chooses, without a prepared page, for sources that connect over CDP and
 * drive the page themselves. */
function sourceBrowsers(
  source: BrowserSource,
  keys: BrowserProviderKeys,
): BrowserSessionLifecycle {
  switch (BROWSER_PROVIDERS[source]) {
    case "hyperbrowser":
      return hyperbrowserLifecycle(keys.hyperbrowserApiKey, source);
    case "kernel":
      return kernelLifecycle(keys.kernelApiKey, source);
  }
}

/** `source`'s sessions from the provider `BROWSER_PROVIDERS` chooses. */
function sourceSessions(
  source: BrowserSource,
  keys: BrowserProviderKeys,
  subresources: BrowserSubresources,
): BrowserSessions {
  return providerSessions(
    BROWSER_PROVIDERS[source],
    keys,
    source,
    subresources,
  );
}

/** `sourceSessions` for a source with its own Kernel caps: on Kernel, each
 * browser is metered in `database`'s `kernel_browser_usage` and, once the
 * source's daily or monthly cap is spent, its create is refused, deferring
 * the chunk, without a request to Kernel (`KernelUsage.metered`). Another
 * provider has no Kernel cap, so its sessions are returned unmetered. */
function meteredSourceSessions(
  source: BrowserSource & MeteredKernelSource,
  keys: BrowserProviderKeys,
  database: KernelUsageBacking,
  subresources: BrowserSubresources,
): BrowserSessions {
  const sessions = sourceSessions(source, keys, subresources);
  return sessions.provider === "kernel"
    ? KernelUsage.metered(sessions, { database, source })
    : sessions;
}

/** How each provider's refusals and leftovers are reported. */
const PROVIDERS: Readonly<
  Record<
    BrowserProvider,
    {
      readonly capacityDeferral: (
        cause: unknown,
      ) => ProviderCapacityDeferred | null;
      readonly unstopped: (id: string, cause: unknown) => string;
    }
  >
> = {
  hyperbrowser: {
    capacityDeferral: HyperbrowserSessions.capacityDeferral,
    unstopped: (id, cause) =>
      `Hyperbrowser session ${id} did not stop: ${String(cause)}. Hyperbrowser ends it ${HYPERBROWSER_SESSION_TIMEOUT_MINUTES} minutes after it started; stop it in the Hyperbrowser dashboard to end billing sooner.`,
  },
  kernel: {
    capacityDeferral: (cause) =>
      cause instanceof KernelBudgetSpent ||
      cause instanceof KernelLedgerUnreadable
        ? new ProviderCapacityDeferred({
            provider: "The Kernel spend guard",
            detail: cause.message,
          })
        : KernelSessions.capacityDeferral(cause),
    unstopped: (id, cause) =>
      `Kernel browser ${id} was not deleted: ${String(cause)}. Kernel deletes it ${KERNEL_SESSION_TIMEOUT_SECONDS} seconds after its CDP connection closed; delete it with DELETE /browsers/${id} or in the Kernel dashboard to end billing sooner.`,
  },
};

/** One session page for the enclosing scope, stopped when it closes. The
 * plan's concurrent session refusal defers the chunk. A failed open stops the
 * session it created at once, so it is neither billed until the scope closes
 * nor counted against the plan when the next use creates another. */
function acquirePage(
  sessions: BrowserSessions,
): Effect.Effect<
  BrowserDocumentPage,
  BrowserSessionError | ProviderCapacityDeferred,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const attempt = yield* Scope.fork(
      yield* Effect.scope,
      ExecutionStrategy.sequential,
    );
    return yield* openPage(sessions).pipe(
      Scope.extend(attempt),
      Effect.onError((cause) => Scope.close(attempt, Exit.failCause(cause))),
    );
  });
}

/** One started session for the enclosing scope, under the session lease it
 * takes in the same scope, so the session stops before the lease is
 * released. A busy lease, or a create the provider refused for capacity,
 * credit or plan limits, defers the chunk; a stop that fails is logged, since
 * the provider ends the session on its own timeout. The session id is logged,
 * so a run can be matched to the provider's usage. */
function acquireSession(
  sessions: BrowserSessionLifecycle,
): Effect.Effect<BrowserSessionHandle, BrowserOpenError, Scope.Scope> {
  return sessions.lease.pipe(
    Effect.zipRight(startSession(sessions)),
    Effect.tap((session) =>
      Effect.logInfo(`Opened ${sessions.provider} session ${session.id}`),
    ),
  );
}

/** `acquireSession` without the lease, for `openPage`, whose caller
 * `acquireBrowser` holds the lease for the whole scope already. */
function startSession(
  sessions: BrowserSessionLifecycle,
): Effect.Effect<
  BrowserSessionHandle,
  BrowserSessionError | ProviderCapacityDeferred,
  Scope.Scope
> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => sessions.create(),
      catch: (cause) =>
        PROVIDERS[sessions.provider].capacityDeferral(cause) ??
        new BrowserSessionError({ phase: "open", cause }),
    }),
    (s) =>
      Effect.tryPromise(() => sessions.stop(s.id)).pipe(
        Effect.catchAll((cause) =>
          Effect.logWarning(
            PROVIDERS[sessions.provider].unstopped(s.id, cause.error),
          ),
        ),
      ),
  );
}

function openPage(
  sessions: BrowserSessions,
): Effect.Effect<
  BrowserDocumentPage,
  BrowserSessionError | ProviderCapacityDeferred,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const session = yield* startSession(sessions);
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => sessions.connect(session.wsEndpoint),
        catch: (cause) => new BrowserSessionError({ phase: "open", cause }),
      }),
      (c) => Effect.promise(() => c.close().catch(() => undefined)),
    );
    return connection.page;
  });
}

/** A browser transport for the enclosing scope that takes its session lease,
 * then opens its session, on first use. A chunk that sends no request holds
 * neither, and one still waiting for the lease or a shared host turn holds no
 * billed session. A failed or interrupted lease or open leaves the next use
 * to try again, and the scope releases whatever it acquired: the session
 * first, then the lease. */
function acquireBrowser(
  sessions: BrowserSessions,
  mode: BrowserDocumentMode,
  requestTimeoutMs = BROWSER_REQUEST_TIMEOUT_MS,
): Effect.Effect<LazyDocumentTransport, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const leased = yield* SynchronizedRef.make(false);
    const lease = SynchronizedRef.updateEffect(leased, (held) =>
      held
        ? Effect.succeed(true)
        : sessions.lease.pipe(Scope.extend(scope), Effect.as(true)),
    );
    const opened = yield* SynchronizedRef.make<DocumentTransport | null>(null);
    const keep = (
      transport: DocumentTransport,
    ): [DocumentTransport, DocumentTransport] => [transport, transport];
    const open = lease.pipe(
      Effect.zipRight(
        SynchronizedRef.modifyEffect(opened, (current) =>
          current
            ? Effect.succeed(keep(current))
            : acquirePage(sessions).pipe(
                Scope.extend(scope),
                Effect.map((page) =>
                  keep(browser(page, mode, requestTimeoutMs)),
                ),
              ),
        ),
      ),
    );
    return { lease, open };
  });
}

export const DocumentTransport = {
  native,
  /** The native transport as a `LazyDocumentTransport`: no lease and no
   * session. */
  nativeLazy: {
    lease: Effect.void,
    open: Effect.succeed(native),
  } satisfies LazyDocumentTransport,
  proxied,
  proxiedLazy,
  browser,
  preparePage,
  hyperbrowser,
  kernel,
  providerSessions,
  sourceSessions,
  meteredSourceSessions,
  sourceBrowsers,
  acquireSession,
  acquireBrowser,
} as const;
