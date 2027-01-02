import { CONTAINER_CHUNK_TIMEOUT_MS } from "@junkyard-index/inventory/chunk-limits";
import {
  INGESTION_SOURCES,
  type IngestionSource,
} from "../../src/lib/ingestion-source";
import {
  withRequestChunkRecorder,
  type ChunkRecordingSink,
} from "../../src/server/ingestion/page-recorder";
import type { KernelUsageEntry } from "../../src/server/ingestion/kernel-usage-store";
import type { ChunkRequestPayload } from "./server";

const HEARTBEAT_MS = 60_000;
const DRAIN_FLUSH_MS = 25_000;
const MAX_INLINE_CURSOR = 4_096;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 1_500, 3_000];
const DEFAULT_MAX_CHUNK_SILENCE_MS = CONTAINER_CHUNK_TIMEOUT_MS;
const SOURCES = new Set<string>(INGESTION_SOURCES);

export interface AutonomousRunStartPayload {
  readonly runnerKey: string;
  readonly source: IngestionSource;
  readonly urgiisTenantCode?: string;
  readonly day: string;
  readonly runId: string;
  readonly leaseToken: string;
  readonly workerUrl: string;
  readonly checkpointKey?: string | null;
  readonly previousCursor?: unknown;
  readonly previousCheckpointState?: string;
  readonly previousCheckpointStatePath?: string;
  readonly sourceContext?: unknown;
  readonly recordingEnabled?: boolean;
}

export function parseAutonomousRunStartPayload(
  raw: unknown,
): AutonomousRunStartPayload | null {
  if (typeof raw !== "object" || raw === null) return null;
  const b = raw as Record<string, unknown>;
  return "runnerKey,source,day,runId,leaseToken,workerUrl"
    .split(",")
    .every((k) => typeof b[k] === "string" && (b[k] as string).length > 0) &&
    SOURCES.has(b.source as string) &&
    /^\d{4}-\d{2}-\d{2}$/u.test(b.day as string)
    ? (raw as AutonomousRunStartPayload)
    : null;
}

export interface AutonomousChunkResult {
  readonly status: "paused" | "complete" | "failed";
  readonly terminal: boolean;
  readonly cursor: unknown;
  readonly checkpointState?: unknown;
  readonly checkpointStatePath?: string;
  readonly vehicles: readonly unknown[];
  readonly yards: readonly unknown[];
  readonly observedVins: readonly unknown[];
  readonly keptYards?: readonly unknown[];
  readonly preservedModels?: readonly unknown[];
  readonly yardIssues?: readonly unknown[];
  readonly warnings?: readonly string[];
  readonly kernelUsageEvents?: readonly unknown[];
  readonly autorecyclerOrgGeoUpdates?: readonly unknown[];
  readonly weberbrothersDetailUpdates?: Readonly<Record<string, unknown>>;
  readonly restart?: boolean;
  readonly errors: readonly string[];
  readonly retryAfterMs?: number;
  readonly deferral?: { readonly kind?: "refusal" | "transient" };
}

/** A metered source's failed chunk, with the Kernel browsers it opened, so
 * their cost still counts toward the source's daily and monthly caps. */
export class MeteredChunkFailure extends Error {
  constructor(
    cause: unknown,
    readonly kernelUsageEvents: readonly KernelUsageEntry[],
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "MeteredChunkFailure";
  }
}

interface RunnerDeps {
  readonly secret: string | undefined;
  readonly runChunk: (p: ChunkRequestPayload) => Promise<AutonomousChunkResult>;
  readonly fetchImpl?: typeof fetch;
  readonly overrideRecordingSink?: ChunkRecordingSink;
  readonly heartbeatMs?: number;
  readonly requestTimeoutMs?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly maxChunkSilenceMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly sampleRss?: () => number;
  readonly onRunStart?: () => void;
  readonly onRunEnd?: () => void;
  readonly onLeaseRevoked?: () => void;
}

class LeaseRevokedError extends Error {}

async function runAutonomousLoop(
  deps: RunnerDeps,
  p: AutonomousRunStartPayload,
  ctrl: { stop: boolean; revoked: boolean },
) {
  const { runnerKey, source, day, runId, leaseToken } = p;
  const fetchFn = deps.fetchImpl ?? fetch;
  const requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const maxChunkSilenceMs =
    deps.maxChunkSilenceMs ?? DEFAULT_MAX_CHUNK_SILENCE_MS;
  const nowFn = deps.now ?? Date.now;
  const sleepFn =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = p.workerUrl.replace(/\/+$/u, "");
  const run = runId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128) || "run";
  const reqId = { source, day, runId };
  const meta = { runnerKey, runId, leaseToken };
  const pfx = `progress/v2/${day}/${runnerKey}`;
  const r2 = `${base}/internal/run/${encodeURIComponent(runId)}/storage/`;
  const hdrs = {
    authorization: `Bearer ${deps.secret ?? ""}`,
    "x-runner-key": runnerKey,
    "x-run-id": runId,
    "x-lease-token": leaseToken,
  };

  let cursor: unknown;
  let cpState: unknown = p.previousCheckpointState;
  let cpPath: string | undefined = p.previousCheckpointStatePath;
  const parts: string[] = [];
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const kernelUsageById = new Map<string, Record<string, unknown>>();
  const mergeKernelUsageInto = (
    target: Map<string, Record<string, unknown>>,
    events: Iterable<unknown> | undefined,
  ) => {
    if (!events) return;
    for (const ev of events) {
      if (!isRecord(ev) || typeof ev.id !== "string" || ev.id.length === 0)
        continue;
      const prev = target.get(ev.id);
      target.set(
        ev.id,
        prev ? { ...prev, ...ev, endedAt: ev.endedAt ?? prev.endedAt } : ev,
      );
    }
  };
  let lastCp: string | null = p.checkpointKey ?? null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let chunkSeq = 0;
  let peakRssBytes = 0;
  let lastChunkActivityAt = nowFn();

  const samplePeakRss = () => {
    const rss = deps.sampleRss ? deps.sampleRss() : process.memoryUsage().rss;
    if (Number.isFinite(rss) && rss > peakRssBytes)
      peakRssBytes = Math.round(rss);
    return {
      peakRssBytes,
      peakRssMiB: Math.round((peakRssBytes / 1_048_576) * 10) / 10,
    };
  };

  const selfExit = () => {
    if (ctrl.revoked) return;
    ctrl.revoked = true;
    ctrl.stop = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    deps.onLeaseRevoked?.();
  };

  const buildChunkSourceContext = (): unknown => {
    if (kernelUsageById.size === 0) return p.sourceContext;
    if (isRecord(p.sourceContext)) {
      if (p.sourceContext.kernelUsageError !== undefined)
        return p.sourceContext;
      const merged = new Map<string, Record<string, unknown>>();
      mergeKernelUsageInto(
        merged,
        Array.isArray(p.sourceContext.kernelUsage)
          ? p.sourceContext.kernelUsage
          : undefined,
      );
      mergeKernelUsageInto(merged, kernelUsageById.values());
      return { ...p.sourceContext, kernelUsage: [...merged.values()] };
    }
    return { kernelUsage: [...kernelUsageById.values()] };
  };

  const isTransientStatus = (status: number) =>
    status >= 500 || status === 429 || status === 408;

  const fetchWithRetry = async (
    method: "GET" | "PUT" | "POST",
    url: string,
    init: { headers: Record<string, string>; body?: string },
  ): Promise<Response> => {
    for (let attempt = 0; ; attempt += 1) {
      if (ctrl.revoked) throw new LeaseRevokedError();
      const ac = new AbortController();
      const timeoutId = setTimeout(() => ac.abort(), requestTimeoutMs);
      let res: Response;
      try {
        res = await fetchFn(url, {
          method,
          headers: init.headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: ac.signal,
        });
      } catch (err) {
        if (ctrl.revoked) throw new LeaseRevokedError();
        const delay = retryDelaysMs[attempt];
        if (delay === undefined) throw err;
        await sleepFn(delay);
        continue;
      } finally {
        clearTimeout(timeoutId);
      }
      if (res.status === 409) {
        selfExit();
        throw new LeaseRevokedError();
      }
      if (res.ok) return res;
      const delay = isTransientStatus(res.status)
        ? retryDelaysMs[attempt]
        : undefined;
      if (delay !== undefined) {
        await sleepFn(delay);
        continue;
      }
      const label = url.includes("/storage/")
        ? "Autonomous R2 storage proxy"
        : "Autonomous coordinator callback";
      throw new Error(`${label} ${method} ${url} (${res.status})`);
    }
  };

  const send = async (
    method: "PUT" | "POST",
    url: string,
    body: string,
    ct = "application/json",
  ) => {
    await fetchWithRetry(method, url, {
      headers: {
        ...hdrs,
        "content-type": ct,
        "content-length": String(Buffer.byteLength(body)),
      },
      body,
    });
  };

  const put = (k: string, v: unknown, ct?: string) =>
    send("PUT", `${r2}${k}`, ct ? String(v) : JSON.stringify(v), ct);
  const cb = (route: string, extra: Record<string, unknown>) =>
    send(
      "POST",
      `${base}/internal/run/${route}`,
      JSON.stringify({ ...meta, ...extra }),
    );
  const beat = () =>
    cb("heartbeat", {
      prog: parts.length,
      cp: lastCp,
      ...samplePeakRss(),
    }).catch((err) => {
      if (err instanceof LeaseRevokedError) throw err;
    });
  const kernelUsageExtra = (): Record<string, unknown> =>
    kernelUsageById.size > 0
      ? { kernelUsageEvents: [...kernelUsageById.values()] }
      : {};
  const saveCp = async () => {
    if (ctrl.revoked) return;
    const ck = `${pfx}/checkpoint.json`;
    await put(ck, {
      cursor,
      checkpointStatePath: cpPath,
      parts,
      ...kernelUsageExtra(),
    });
    lastCp = `${ck}#${parts.length}`;
  };
  const stop = async (route: string, extra: Record<string, unknown>) => {
    await saveCp();
    await cb(route, { ...extra, ...kernelUsageExtra(), cp: lastCp });
  };
  timer = setInterval(() => {
    if (nowFn() - lastChunkActivityAt > maxChunkSilenceMs) {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      ctrl.stop = true;
      return;
    }
    void beat().catch(() => {});
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  try {
    await beat();
    if (ctrl.revoked) return;

    if (p.checkpointKey) {
      const ckPath = p.checkpointKey.split("#")[0];
      const res = await fetchWithRetry("GET", `${r2}${ckPath}`, {
        headers: hdrs,
      });
      const parsed: unknown = await res.json();
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error(`Invalid autonomous checkpoint payload at ${ckPath}`);
      }
      const s = parsed as Record<string, unknown>;
      const sp = s.checkpointStatePath;
      cursor = s.cursor;
      cpPath = typeof sp === "string" ? sp : undefined;
      cpState = undefined;
      if (Array.isArray(s.parts)) parts.push(...(s.parts as string[]));
      if (Array.isArray(s.kernelUsageEvents))
        mergeKernelUsageInto(kernelUsageById, s.kernelUsageEvents);
      if (cpPath) {
        const stRes = await fetchWithRetry("GET", `${r2}${cpPath}`, {
          headers: hdrs,
        });
        cpState = await stRes.text();
      }
    }

    while (!ctrl.stop) {
      chunkSeq += 1;
      samplePeakRss();
      const c = await withRequestChunkRecorder(
        {
          ...reqId,
          rawRecording: p.recordingEnabled
            ? { enabled: true, chunkSeq }
            : undefined,
          secret: deps.secret,
          overrideSink: deps.overrideRecordingSink,
        },
        () =>
          deps.runChunk({
            ...reqId,
            urgiisTenantCode: p.urgiisTenantCode,
            checkpointStateScope: { day, runnerKey },
            cursor,
            checkpointState: cpState,
            checkpointStatePath: cpPath,
            previousCursor:
              cursor === undefined ? (p.previousCursor ?? null) : null,
            sourceContext: buildChunkSourceContext(),
          }),
      );
      lastChunkActivityAt = nowFn();
      samplePeakRss();
      if (ctrl.revoked) return;

      if (c.kernelUsageEvents?.length)
        mergeKernelUsageInto(kernelUsageById, c.kernelUsageEvents);

      if (c.status === "failed") {
        if (c.kernelUsageEvents?.length) {
          const part = `${pfx}/parts/${run}-p${parts.length}.json`;
          await put(part, {
            source,
            status: "paused",
            terminal: false,
            cursor: null,
            pagesProcessed: 0,
            raw: 0,
            processed: 0,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
            kernelUsageEvents: c.kernelUsageEvents,
          });
          parts.push(part);
          await saveCp();
        }
        return await cb("failed", {
          error: c.errors.join("; ") || "Chunk failed",
          ...kernelUsageExtra(),
          cp: lastCp,
        });
      }

      cursor = c.cursor;
      cpPath = c.restart
        ? c.checkpointStatePath
        : (c.checkpointStatePath ?? cpPath);
      const hasState = typeof c.checkpointState === "string";
      if (hasState) {
        cpPath =
          cpPath ??
          `checkpoint-state/v1/${day}/${runnerKey}/${run}-s${parts.length}.json.gz`;
        await put(cpPath, c.checkpointState, "text/plain");
      }
      cpState = undefined;

      const hasData =
        c.vehicles.length > 0 ||
        c.yards.length > 0 ||
        c.observedVins.length > 0 ||
        Boolean(
          c.restart ||
          c.keptYards?.length ||
          c.preservedModels?.length ||
          c.yardIssues?.length ||
          c.warnings?.length ||
          c.kernelUsageEvents?.length ||
          c.autorecyclerOrgGeoUpdates?.length ||
          (c.weberbrothersDetailUpdates &&
            Object.keys(c.weberbrothersDetailUpdates).length > 0),
        );
      if (hasData) {
        const part = `${pfx}/parts/${run}-p${parts.length}.json`;
        await put(part, {
          ...c,
          checkpointState: undefined,
          retryAfterMs: undefined,
          deferral: undefined,
          source,
          status: "paused",
          terminal: false,
          cursor: null,
          errors: [],
        });
        parts.push(part);
      }
      if (hasData || hasState) await saveCp();

      if (c.terminal) {
        const cursorKey =
          cursor !== undefined &&
          Buffer.byteLength(JSON.stringify(cursor)) > MAX_INLINE_CURSOR
            ? `${pfx}/parts/${run}-cursor.json`
            : undefined;
        if (cursorKey) await put(cursorKey, cursor);
        const rss = samplePeakRss();
        const manifest = `${pfx}/complete-${run}.json`;
        await put(manifest, {
          version: 1,
          runnerKey,
          ...reqId,
          parts,
          cursor: cursorKey ? undefined : cursor,
          cursorKey,
          checkpointStatePath: cpPath,
          ...rss,
        });
        return await cb("complete", { manifest, ...rss });
      }
      if (c.retryAfterMs && c.retryAfterMs > 0)
        return await stop("cooldown", {
          retryMs: c.retryAfterMs,
          mode: c.deferral?.kind ?? "refusal",
        });
    }

    if (!ctrl.revoked) await stop("interrupted", {});
  } catch (err) {
    if (err instanceof LeaseRevokedError || ctrl.revoked) return;
    if (err instanceof MeteredChunkFailure)
      mergeKernelUsageInto(kernelUsageById, err.kernelUsageEvents);
    await cb("failed", {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      ...kernelUsageExtra(),
      cp: lastCp,
    }).catch(() => {});
  } finally {
    if (timer !== null) clearInterval(timer);
    deps.onRunEnd?.();
  }
}

export function createAutonomousRunner(deps: RunnerDeps) {
  let active: { runId: string; stop: () => void; done: Promise<void> } | null =
    null;
  return {
    get isRunning() {
      return active !== null;
    },
    start(p: AutonomousRunStartPayload) {
      if (active?.runId === p.runId)
        return { ok: true as const, status: 202 as const };
      if (active) return { ok: false as const, status: 409 as const };
      deps.onRunStart?.();
      const ctrl = { stop: false, revoked: false };
      const done = runAutonomousLoop(deps, p, ctrl).finally(() => {
        if (active?.runId === p.runId) active = null;
      });
      active = { runId: p.runId, stop: () => (ctrl.stop = true), done };
      return { ok: true as const, status: 202 as const };
    },
    async checkpointAndStop(timeoutMs = DRAIN_FLUSH_MS) {
      if (!active) return { flushed: true };
      active.stop();
      await Promise.race([
        active.done,
        new Promise<void>((r) => setTimeout(r, timeoutMs)),
      ]);
      return { flushed: active === null };
    },
  };
}
