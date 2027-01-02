import { z } from "zod";
import type { DocumentResponse } from "./document-transport";

/**
 * Reads pages behind a Cloudflare challenge through the camoucat service in
 * `scripts/boat-reader`, on a Boat machine that sleeps between crawls. `ready`
 * wakes the machine and starts the service; each call moves its auto-stop, so
 * the machine stops by itself after the last chunk.
 */
export interface BoatReaderConfig {
  readonly apiKey: string;
  readonly sandboxId: string;
  /** Shared with the service, which refuses every request without it. */
  readonly token: string;
  readonly proxyUrl: string;
}

const API = "https://boat.dev/api/v1";
const PORT = 8377;
const AUTO_STOP_SECONDS = 20 * 60;
const WAKE_TIMEOUT_MS = 90_000;
const POLL_MS = 1_500;
const API_TIMEOUT_MS = 30_000;
const START_COMMAND =
  "cd /home/user/reader && exec ./venv/bin/python -W ignore server.py";

export type BoatReaderErrorReason = "challenge" | "timeout" | "browser";

const SandboxSchema = z.object({ sandbox: z.object({ state: z.string() }) });
const HostSchema = z.object({ url: z.string().url() });
const ErrorBodySchema = z.object({
  error: z.string().optional(),
  reason: z.enum(["challenge", "timeout", "browser"]).optional(),
});
const PageSchema = z.object({
  status: z.number().int().min(200).max(599),
  url: z.string(),
  redirected: z.boolean(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

const RUNNING = new Set(["ready", "idle", "running"]);
const STOPPED = new Set(["archived", "archiving"]);
const NULL_BODY_STATUS = new Set([204, 205, 304]);

function parseReadErrorReason(
  status: number,
  headerReason: string | null,
  bodyText: string,
): BoatReaderErrorReason | undefined {
  const normalizedHeader = headerReason?.trim().toLowerCase();
  if (
    normalizedHeader === "challenge" ||
    normalizedHeader === "timeout" ||
    normalizedHeader === "browser"
  ) {
    return normalizedHeader;
  }
  if (bodyText.length > 0) {
    try {
      const parsed = ErrorBodySchema.safeParse(JSON.parse(bodyText));
      if (parsed.success) {
        if (parsed.data.reason !== undefined) return parsed.data.reason;
        if (
          parsed.data.error !== undefined &&
          /timeout|cancelled/i.test(parsed.data.error)
        ) {
          return "timeout";
        }
      }
    } catch {
      // Upstream gateways can answer non-JSON 502/504 error pages.
    }
  }
  if (status === 504) return "timeout";
  if (status === 502) return "browser";
  return undefined;
}

/** The reader could not be used. No page was read, so prior inventory stays. */
export class BoatReaderError extends Error {
  override readonly name = "BoatReaderError";
  readonly operation: string;
  readonly status?: number;
  readonly reason?: BoatReaderErrorReason;
  constructor(
    operation: string,
    detail: string,
    status?: number,
    reason?: BoatReaderErrorReason,
  ) {
    super(
      `Boat reader ${operation} failed: ${detail}. No page was read; check the machine with \`boat info\` and docs/runbooks/boat-reader.md.`,
    );
    this.operation = operation;
    this.status = status;
    this.reason = reason;
  }
}

export const BoatReaderConfig = {
  /** Null unless every value is set: a tenant that needs it then fails closed. */
  fromEnv(source: {
    readonly BOAT_API_KEY?: string;
    readonly BOAT_READER_SANDBOX_ID?: string;
    readonly BOAT_READER_TOKEN?: string;
    readonly INGESTION_PROXY_URL?: string;
  }): BoatReaderConfig | null {
    const {
      BOAT_API_KEY: apiKey,
      BOAT_READER_SANDBOX_ID: sandboxId,
      BOAT_READER_TOKEN: token,
    } = source;
    const proxyUrl = source.INGESTION_PROXY_URL?.trim();
    return apiKey && sandboxId && token && proxyUrl
      ? { apiKey, sandboxId, token, proxyUrl }
      : null;
  },
} as const;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

interface Service {
  readonly origin: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface BoatReader {
  /** Wakes the machine and starts the service, once per reader. */
  readonly ready: () => Promise<void>;
  /** One page, opened from `landing` on the same origin. The service keeps
   * `pacingMs` after a read this client gave up on. */
  readonly read: (
    url: string,
    landing: string,
    init: {
      readonly signal: AbortSignal;
      readonly timeoutMs: number;
      readonly pacingMs: number;
      /** Optional lifecycle callback for readers that serialize opens across
       * yards, so waiting in the open queue is distinguished from an active
       * read attempt. */
      readonly onPhase?: (phase: "queued" | "reading") => void;
    },
  ) => Promise<DocumentResponse>;
  /** True when the reader starts its own `timeoutMs` timer after any shared
   * open-queue wait, so the caller passes only the outer abort signal. */
  readonly managesReadTimeout?: boolean;
  /** Deletes any held remote browser once no more browser-backed yards remain
   * in the run, so idle browsers do not keep billing during hand-over or publish. */
  readonly release?: () => Promise<void>;
}

export function boatReader(
  config: BoatReaderConfig,
  options: {
    readonly fetch?: Fetch;
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
): BoatReader {
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const sleep =
    options.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  const api = async (method: string, path: string, body?: object) => {
    const response = await send(`${API}/sandboxes/${config.sandboxId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok)
      throw new BoatReaderError(
        `${method} ${path || "/"}`,
        `Boat answered HTTP ${response.status}: ${text.slice(0, 200)}`,
        response.status,
      );
    const json: unknown = JSON.parse(text);
    return json;
  };
  const state = async () =>
    SandboxSchema.parse(await api("GET", "")).sandbox.state;

  /** Boat swaps the token in a private port's URL for a cookie, in a redirect
   * that `fetch` would follow without it. */
  const connect = async (hosted: string): Promise<Service> => {
    const response = await send(hosted, {
      redirect: "manual",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    await response.body?.cancel();
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    if (!cookie)
      throw new BoatReaderError(
        "connect",
        `Boat gave no access cookie for the port (HTTP ${response.status})`,
      );
    return {
      origin: new URL(hosted).origin,
      headers: { cookie, "x-reader-token": config.token },
    };
  };
  const healthy = async (service: Service) => {
    try {
      const response = await send(service.origin + "/health", {
        headers: service.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  };

  const wake = async (): Promise<Service> => {
    const polls = Math.ceil(WAKE_TIMEOUT_MS / POLL_MS);
    let current = await state();
    if (STOPPED.has(current)) {
      await api("POST", "/resume", { ttlSeconds: AUTO_STOP_SECONDS });
      current = await state();
    } else await api("PATCH", "", { ttlSeconds: AUTO_STOP_SECONDS });
    for (let poll = 0; !RUNNING.has(current); poll++) {
      if (poll === polls)
        throw new BoatReaderError("wake", `the machine is still ${current}`);
      await sleep(POLL_MS);
      current = await state();
    }
    const service = await connect(
      HostSchema.parse(await api("POST", "/host", { port: PORT })).url,
    );
    if (await healthy(service)) return service;
    await api("POST", "/commands", {
      command: START_COMMAND,
      // Boat does not save a command's `env` in its history.
      env: { READER_TOKEN: config.token },
      detached: true,
    });
    for (let poll = 0; poll < polls; poll++) {
      if (await healthy(service)) return service;
      await sleep(POLL_MS);
    }
    throw new BoatReaderError("start", "the service did not answer /health");
  };

  let service: Promise<Service> | null = null;
  const awake = () => {
    service ??= wake().catch((cause: unknown) => {
      service = null;
      throw cause;
    });
    return service;
  };

  return {
    ready: async () => {
      await awake();
    },
    read: async (url, landing, { signal, timeoutMs, pacingMs }) => {
      const { origin, headers } = await awake();
      const response = await send(origin + "/read", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        redirect: "manual",
        body: JSON.stringify({
          url,
          landing,
          proxy: config.proxyUrl,
          timeoutMs,
          pacingMs,
        }),
        signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const reason = parseReadErrorReason(
          response.status,
          response.headers.get("x-boat-error-kind"),
          text.slice(0, 1024),
        );
        throw new BoatReaderError(
          "read",
          `the service answered HTTP ${response.status}`,
          response.status,
          reason,
        );
      }
      const page = PageSchema.parse(await response.json());
      return {
        status: page.status,
        url: page.url,
        redirected: page.redirected,
        headers: new Headers(page.headers),
        body: NULL_BODY_STATUS.has(page.status)
          ? null
          : new Response(page.body).body,
      };
    },
  };
}
