import { Option, Predicate, Schema } from "effect";

export const PREVIEW_SMOKE_PATHS = [
  "/",
  "/search",
  "/pricing",
  "/auth/sign-in",
  "/api/auth/ok",
  "/api/dashboard/search?q=Civic",
  "/og/v1/make/ford.png",
] as const;

const OG_SMOKE_PATH = "/og/v1/make/ford.png";
const FALLBACK_SOCIAL_CARD_PATH = "/social-card-v2.png";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function hasPngSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;

  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }

  return true;
}

const DEFAULT_READY_MAX_ATTEMPTS = 20;
const DEFAULT_READY_INTERVAL_MS = 3_000;
const DEFAULT_PROPAGATION_MAX_ATTEMPTS = 20;
const DEFAULT_PROPAGATION_INTERVAL_MS = 3_000;
const DEFAULT_APP_ERROR_MAX_ATTEMPTS = 4;
const DEFAULT_APP_ERROR_INTERVAL_MS = 2_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const AuthOkResponse = Schema.Struct({
  ok: Schema.Literal(true),
});

export interface SmokePreviewOptions {
  readonly paths?: readonly string[] | undefined;
  readonly readyMaxAttempts?: number | undefined;
  readonly readyIntervalMs?: number | undefined;
  readonly propagationMaxAttempts?: number | undefined;
  readonly propagationIntervalMs?: number | undefined;
  readonly appErrorMaxAttempts?: number | undefined;
  readonly appErrorIntervalMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly fetchImpl?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  readonly log?: ((message: string) => void) | undefined;
}

function hasNoindexHeader(robots: string | null): boolean {
  return robots !== null && robots.toLowerCase().includes("noindex");
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");

  if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
    throw new Error(`Expected preview URL starting with http(s)://, got: ${raw}`);
  }

  return trimmed;
}

function requestInit(timeoutMs: number): RequestInit {
  return {
    redirect: "manual",
    cache: "no-store",
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : undefined),
  };
}

export async function smokeCheckPreview(
  baseUrl: string,
  options: SmokePreviewOptions = {},
): Promise<void> {
  const base = normalizeBaseUrl(baseUrl);
  const paths = options.paths ?? PREVIEW_SMOKE_PATHS;
  const readyMaxAttempts = options.readyMaxAttempts ?? DEFAULT_READY_MAX_ATTEMPTS;
  const readyIntervalMs = options.readyIntervalMs ?? DEFAULT_READY_INTERVAL_MS;
  const propagationMaxAttempts = options.propagationMaxAttempts ?? DEFAULT_PROPAGATION_MAX_ATTEMPTS;
  const propagationIntervalMs = options.propagationIntervalMs ?? DEFAULT_PROPAGATION_INTERVAL_MS;
  const appErrorMaxAttempts = options.appErrorMaxAttempts ?? DEFAULT_APP_ERROR_MAX_ATTEMPTS;
  const appErrorIntervalMs = options.appErrorIntervalMs ?? DEFAULT_APP_ERROR_INTERVAL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const fetchImpl =
    options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));

  const sleepImpl =
    options.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));

  // Brand-new *.workers.dev routes can take several seconds to propagate at the edge.
  let ready = false;
  let lastReadyDetail = "no response";

  for (let attempt = 1; attempt <= readyMaxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(`${base}/`, requestInit(requestTimeoutMs));
      const robots = res.headers.get("x-robots-tag");

      if (res.status === 200 && hasNoindexHeader(robots)) {
        log(`Preview edge ready on attempt ${attempt}`);
        ready = true;
        break;
      }

      lastReadyDetail = `HTTP ${res.status} (x-robots-tag=${robots ?? "<missing>"})`;
    } catch (error) {
      lastReadyDetail = Predicate.isError(error) ? error.message : String(error);
    }

    log(
      `Waiting for workers.dev propagation (attempt ${attempt}/${readyMaxAttempts}: ${lastReadyDetail})`,
    );

    if (attempt < readyMaxAttempts) await sleepImpl(readyIntervalMs);
  }

  if (!ready) {
    throw new Error(`Preview URL did not become ready in time (last result: ${lastReadyDetail}).`);
  }

  for (const path of paths) {
    let passed = false;
    let status = 0;
    let robots = "";
    let lastDetail = "no response";
    let appErrorCount = 0;

    for (let attempt = 1; attempt <= propagationMaxAttempts; attempt += 1) {
      let res: Response;

      try {
        res = await fetchImpl(`${base}${path}`, requestInit(requestTimeoutMs));
      } catch (error) {
        status = 0;
        robots = "";
        lastDetail = Predicate.isError(error) ? error.message : String(error);
        log(
          `Retrying ${path} after fetch error (${lastDetail}, attempt ${attempt}/${propagationMaxAttempts})`,
        );

        if (attempt < propagationMaxAttempts) await sleepImpl(propagationIntervalMs);
        continue;
      }

      status = res.status;
      robots = res.headers.get("x-robots-tag") ?? "";
      const fromPreviewWorker = hasNoindexHeader(robots);

      if (status === 200 && fromPreviewWorker) {
        if (path === "/api/auth/ok") {
          const data = await res.json();

          if (Option.isNone(Schema.decodeUnknownOption(AuthOkResponse)(data))) {
            throw new Error(
              `Expected preview /api/auth/ok to return ok:true, got ${JSON.stringify(data)}`,
            );
          }
        }

        if (path === OG_SMOKE_PATH) {
          const contentType = res.headers.get("content-type") ?? "";

          if (!contentType.toLowerCase().includes("image/png")) {
            throw new Error(
              `Expected preview ${OG_SMOKE_PATH} to return image/png, got ${contentType || "<missing>"}`,
            );
          }

          const ogBytes = new Uint8Array(await res.arrayBuffer());

          if (!hasPngSignature(ogBytes)) {
            throw new Error(
              `Expected preview ${OG_SMOKE_PATH} to return valid PNG bytes (got ${ogBytes.byteLength} bytes).`,
            );
          }

          const fallbackRes = await fetchImpl(
            `${base}${FALLBACK_SOCIAL_CARD_PATH}`,
            requestInit(requestTimeoutMs),
          );

          if (fallbackRes.status !== 200) {
            throw new Error(
              `Expected preview ${FALLBACK_SOCIAL_CARD_PATH} to return HTTP 200 for OG comparison, got HTTP ${fallbackRes.status}.`,
            );
          }

          const fallbackBytes = new Uint8Array(await fallbackRes.arrayBuffer());

          if (bytesEqual(ogBytes, fallbackBytes)) {
            throw new Error(
              `Expected preview ${OG_SMOKE_PATH} to render a custom PNG, not the shared ${FALLBACK_SOCIAL_CARD_PATH} fallback.`,
            );
          }
        }

        passed = true;
        break;
      }

      lastDetail = `HTTP ${status} (x-robots-tag=${robots || "<missing>"})`;

      // Cloudflare edge propagation misses omit the preview Worker's x-robots-tag header
      // (commonly returning bare HTTP 404/503 even after `/` returned 200 on another front-end).
      // Any non-200 carrying our Worker's noindex header (including persistent 5xx) fails fast.
      if (!fromPreviewWorker) {
        log(`Retrying ${path} after ${lastDetail} (attempt ${attempt}/${propagationMaxAttempts})`);

        if (attempt < propagationMaxAttempts) await sleepImpl(propagationIntervalMs);
        continue;
      }

      appErrorCount += 1;

      if (appErrorCount >= appErrorMaxAttempts || attempt >= propagationMaxAttempts) break;

      log(
        `Retrying ${path} after ${lastDetail} (worker attempt ${appErrorCount}/${appErrorMaxAttempts})`,
      );

      await sleepImpl(appErrorIntervalMs);
    }

    log(`${status} ${path} x-robots-tag=${robots}`);

    if (!passed) {
      throw new Error(`Preview check failed for ${path}: ${lastDetail}`);
    }
  }
}

if (import.meta.main) {
  const previewUrl = process.argv[2] ?? process.env.PREVIEW_URL;

  if (!previewUrl) {
    throw new Error("PREVIEW_URL environment variable or URL argument is required.");
  }

  await smokeCheckPreview(previewUrl);
}
