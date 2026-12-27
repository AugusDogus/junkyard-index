import {
  INGESTION_SOURCES,
  type IngestionSource,
} from "../../src/lib/ingestion-source";
import {
  withRequestChunkRecorder,
  type ChunkRecordingSink,
} from "../../src/server/ingestion/page-recorder";
import type { ChunkRequestPayload } from "./server";

const HEARTBEAT_MS = 60_000;
const DRAIN_FLUSH_MS = 25_000;
const MAX_INLINE_CURSOR = 4_096;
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
  readonly errors: readonly string[];
  readonly retryAfterMs?: number;
  readonly deferral?: { readonly kind?: "refusal" | "transient" };
}

interface RunnerDeps {
  readonly secret: string | undefined;
  readonly runChunk: (p: ChunkRequestPayload) => Promise<AutonomousChunkResult>;
  readonly fetchImpl?: typeof fetch;
  readonly overrideRecordingSink?: ChunkRecordingSink;
  readonly heartbeatMs?: number;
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
  let lastCp: string | null = p.checkpointKey ?? null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let chunkSeq = 0;
  let peakRssBytes = 0;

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
    if (timer !== null) clearInterval(timer);
    deps.onLeaseRevoked?.();
  };

  const send = async (
    method: "PUT" | "POST",
    url: string,
    body: string,
    ct = "application/json",
  ) => {
    const res = await fetchFn(url, {
      method,
      headers: {
        ...hdrs,
        "content-type": ct,
        "content-length": String(Buffer.byteLength(body)),
      },
      body,
    });
    if (res.status === 409) {
      selfExit();
      throw new LeaseRevokedError();
    }
    if (method === "PUT" && !res.ok)
      throw new Error(`PUT ${url} (${res.status})`);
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
  const saveCp = async () => {
    if (ctrl.revoked) return;
    const ck = `${pfx}/checkpoint.json`;
    await put(ck, { cursor, checkpointStatePath: cpPath, parts });
    lastCp = `${ck}#${parts.length}`;
  };
  const stop = async (route: string, extra: Record<string, unknown>) => {
    await saveCp();
    await cb(route, { ...extra, cp: lastCp });
  };
  timer = setInterval(() => {
    void beat().catch(() => {});
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  try {
    await beat();
    if (ctrl.revoked) return;

    if (p.checkpointKey) {
      const res = await fetchFn(`${r2}${p.checkpointKey.split("#")[0]}`, {
        headers: hdrs,
      });
      if (res.status === 409) return selfExit();
      if (res.ok) {
        const s = (await res.json()) as Record<string, unknown>;
        const sp = s.checkpointStatePath;
        cursor = s.cursor;
        cpPath = typeof sp === "string" ? sp : undefined;
        cpState = undefined;
        if (Array.isArray(s.parts)) parts.push(...(s.parts as string[]));
        const stRes = cpPath
          ? await fetchFn(`${r2}${cpPath}`, { headers: hdrs })
          : null;
        if (stRes?.status === 409) return selfExit();
        if (stRes?.ok) cpState = await stRes.text();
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
            sourceContext: p.sourceContext,
          }),
      );
      samplePeakRss();
      if (ctrl.revoked) return;

      cursor = c.cursor;
      cpPath = c.checkpointStatePath ?? cpPath;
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
          c.keptYards?.length ||
          c.preservedModels?.length ||
          c.yardIssues?.length,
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

      if (c.status === "failed")
        return await stop("failed", {
          error: c.errors.join("; ") || "Chunk failed",
        });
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
    await cb("failed", {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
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
