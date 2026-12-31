import { z } from "zod";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  UrgiisCursor,
  URGIIS_MAX_CURSOR_BYTES,
  tenantScope,
  urgiisCursorBase,
  verifyChecksum,
} from "./urgiis-cursor";
import {
  URGIIS_ACTIVE_TENANTS,
  URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS,
  UrgiisTenant,
} from "./urgiis-tenant";
import { urgiisFingerprint } from "./urgiis-traversal";

/** Native pages one chunk reads for each active tenant, bounded further by
 * `URGIIS_LAST_PAGE_START_MS` (90 s) inside the chunk. */
export const URGIIS_CHUNK_PAGES = 10;
/** Hard upper bound accepted by `maxPages` on a URG chunk. */
export const URGIIS_MAX_CHUNK_PAGES = 12;
/**
 * The checkpoint of a run that crawls several tenants at once. Each active
 * tenant has its own `UrgiisCursor` over that tenant alone, so one tenant's
 * frontier, failed reads and cooldown never touch another's. `completed` is in
 * tenant order. Tenants finish in any order, but their inventory is handed over
 * in tenant order (`emitted`), so a car two yards list always goes to the first,
 * as in a serial run. Once every tenant is handed over the checkpoint is the same terminal
 * `UrgiisCursor` a serial run ends with, which history, validation and older
 * deployments already read.
 */
const crawlingSchema = z
  .object({
    ...urgiisCursorBase,
    version: z.literal(3),
    phase: z.literal("crawling"),
    // Leading tenants, in list order, whose inventory the run has handed over.
    emitted: z.number().int().min(0),
    active: z
      .array(z.object({ code: z.string(), cursor: z.unknown() }).strict())
      .max(URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS),
  })
  .strict();
type CrawlingState = Omit<z.infer<typeof crawlingSchema>, "active"> & {
  active: { code: string; cursor: UrgiisCursor }[];
};
export type UrgiisRunCursor =
  | (CrawlingState & { checksum: string })
  | Extract<UrgiisCursor, { phase: "complete" }>;
export type UrgiisCrawlingCursor = Extract<
  UrgiisRunCursor,
  { phase: "crawling" }
>;

const validated = new WeakMap<object, UrgiisCrawlingCursor>();
const checksum = (state: CrawlingState) =>
  "e1-" +
  urgiisFingerprint({
    ...state,
    // Each active cursor's checksum covers its own evidence.
    active: state.active.map(({ code, cursor }) => [code, cursor.checksum]),
    statePath: undefined,
  });

function crawling(
  input: unknown,
  tenants: readonly UrgiisTenant[],
): UrgiisCrawlingCursor {
  const parsed = crawlingSchema.parse(input);
  if (parsed.scope !== tenantScope(tenants))
    throw new Error("IIS tenant qualification changed; restart from the owner");
  const done = parsed.completed.map((c) => c.code);
  const ordered = tenants.filter((t) => done.includes(t.code));
  if (
    ordered.length !== done.length ||
    parsed.completed.some((c, i) => {
      const tenant = ordered[i];
      const minFloor =
        "accepted" in c && c.unreadableModels?.length
          ? Math.max(1, Math.floor((tenant?.minimumInventory ?? 1) * 0.7))
          : (tenant?.minimumInventory ?? 0);
      return (
        c.code !== tenant?.code || ("accepted" in c && c.accepted < minFloor)
      );
    })
  )
    throw new Error("IIS completed tenants or qualified floors changed");
  if (
    parsed.emitted >= tenants.length ||
    tenants.slice(0, parsed.emitted).some((t) => !done.includes(t.code))
  )
    throw new Error("IIS checkpoint handed over an unfinished tenant");
  const unfinished = UrgiisTenant.scheduleOrder(
    tenants,
    parsed.startedAt,
  ).filter((t) => !done.includes(t.code));
  const unrotatedUnfinished = tenants.filter((t) => !done.includes(t.code));
  const activeCodeSet = new Set(parsed.active.map((a) => a.code));
  const coolingNonBoatCount = parsed.active.filter(({ code, cursor }) => {
    const tenant = unfinished.find((t) => t.code === code);
    return (
      tenant !== undefined &&
      tenant.transport !== "boat" &&
      typeof cursor === "object" &&
      cursor !== null &&
      "retryAt" in cursor &&
      typeof cursor.retryAt === "number"
    );
  }).length;
  // Accept legacy mixed HTTP+Boat prefixes, cooling-expanded non-Boat slots,
  // and up to URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS Boat yards regardless of
  // whether Kernel or Boat mode is configured. Non-Boat-first and per-mode
  // concurrency caps apply only when scheduling new slots.
  const firstBoatIndex = unfinished.findIndex((t) => t.transport === "boat");
  const leadingNonBoatsAllActive =
    firstBoatIndex >= 0 &&
    unfinished
      .slice(0, firstBoatIndex)
      .every((t) => t.transport === "boat" || activeCodeSet.has(t.code));
  const nonBoatSlots = Math.min(
    URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS,
    URGIIS_ACTIVE_TENANTS + coolingNonBoatCount,
  );
  const eligible = new Map<string, UrgiisTenant>();
  for (const tenant of unfinished.slice(0, URGIIS_ACTIVE_TENANTS)) {
    eligible.set(tenant.code, tenant);
  }
  if (parsed.startedAt !== null) {
    for (const tenant of unrotatedUnfinished.slice(0, URGIIS_ACTIVE_TENANTS)) {
      if (tenant.transport === "boat") eligible.set(tenant.code, tenant);
    }
  }
  let addedNonBoats = 0;
  for (const tenant of unfinished) {
    if (tenant.transport === "boat") break;
    eligible.set(tenant.code, tenant);
    if (++addedNonBoats >= nonBoatSlots) break;
  }
  if (leadingNonBoatsAllActive) {
    for (const tenant of unfinished
      .filter((t) => t.transport === "boat")
      .slice(0, URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS)) {
      eligible.set(tenant.code, tenant);
    }
    if (parsed.startedAt !== null) {
      for (const tenant of unrotatedUnfinished
        .filter((t) => t.transport === "boat")
        .slice(0, URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS)) {
        eligible.set(tenant.code, tenant);
      }
    }
  }
  const active = parsed.active.map(({ code, cursor }) => {
    const tenant = eligible.get(code);
    if (!tenant)
      throw new Error(`IIS checkpoint crawls ${code} out of tenant order`);
    const own = UrgiisCursor.parse(cursor, [tenant]);
    if (
      own.phase === "complete" ||
      parsed.startedAt === null ||
      own.startedAt !== parsed.startedAt ||
      own.runKind !== parsed.runKind
    )
      throw new Error(`IIS checkpoint of ${code} does not belong to this run`);
    return { code, cursor: own };
  });
  if (new Set(active.map((a) => a.code)).size !== active.length)
    throw new Error("IIS checkpoint crawls a tenant twice");
  if (
    parsed.requests < active.reduce((n, a) => n + a.cursor.requests, 0) ||
    parsed.bytes < active.reduce((n, a) => n + a.cursor.bytes, 0)
  )
    throw new Error("IIS checkpoint request/body accounting is inconsistent");
  const state = { ...parsed, active };
  const cursor = { ...state, checksum: checksum(state) };
  validated.set(cursor, cursor);
  return cursor;
}

/** A tenant's own cursor at the start of its crawl within `run`. */
function begin(
  run: Pick<UrgiisCrawlingCursor, "startedAt" | "runKind" | "asOf">,
  tenant: UrgiisTenant,
): UrgiisCursor {
  return UrgiisCursor.checkpoint(
    {
      ...UrgiisCursor.initial([tenant]),
      startedAt: run.startedAt,
      ...(run.runKind ? { runKind: run.runKind } : {}),
      asOf: run.asOf,
    },
    [tenant],
  );
}

/** A serial checkpoint, from before tenants ran side by side, continues with
 * its current tenant active. */
function fromSerial(
  serial: UrgiisCursor,
  tenants: readonly UrgiisTenant[],
): UrgiisRunCursor {
  if (serial.phase === "complete") return serial;
  const { source, scope, startedAt, runKind, asOf, statePath, stateHash } =
    serial;
  const { requests, bytes, completed } = serial;
  const tenant = tenants[completed.length];
  if (!tenant) throw new Error("IIS working cursor has no next tenant");
  return crawling(
    {
      source,
      version: 3,
      scope,
      startedAt,
      ...(runKind ? { runKind } : {}),
      ...(serial.retryAt === undefined ? {} : { retryAt: serial.retryAt }),
      asOf,
      statePath,
      stateHash,
      requests,
      bytes,
      completed,
      phase: "crawling",
      // A serial run hands a tenant over as it finishes.
      emitted: completed.length,
      active:
        startedAt === null
          ? []
          : [
              {
                code: tenant.code,
                cursor: UrgiisCursor.checkpoint(
                  {
                    ...serial,
                    scope: tenantScope([tenant]),
                    statePath: null,
                    stateHash: null,
                    completed: [],
                  },
                  [tenant],
                ),
              },
            ],
    },
    tenants,
  );
}

function parse(
  input: unknown,
  tenants: readonly UrgiisTenant[] = URGIIS_TENANTS,
): UrgiisRunCursor {
  const cached =
    input !== null && typeof input === "object"
      ? validated.get(input)
      : undefined;
  if (cached && cached.scope === tenantScope(tenants)) return cached;
  const { checksum: signed, ...state } = z
    .object({ checksum: z.string() })
    .passthrough()
    .parse(input);
  if (state.version !== 3)
    return fromSerial(UrgiisCursor.parse(input, tenants), tenants);
  const cursor = crawling(state, tenants);
  verifyChecksum(signed, cursor.checksum, state);
  return cursor;
}

export const UrgiisRunCursor = {
  initial: (
    tenants: readonly UrgiisTenant[] = URGIIS_TENANTS,
  ): UrgiisRunCursor => fromSerial(UrgiisCursor.initial(tenants), tenants),
  begin,
  /** The tenants the chunk from `before` to `after` finished. A resumed
   * workflow replays its stored checkpoint, which can be any distance ahead of
   * the cursor it asked with: more requests than one chunk makes means the
   * tenants were finished, and reported, by earlier chunks. */
  finished(before: UrgiisRunCursor, after: UrgiisRunCursor) {
    return after.requests - before.requests >
      URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS * URGIIS_CHUNK_PAGES
      ? []
      : after.completed.filter(
          (done) => !before.completed.some((c) => c.code === done.code),
        );
  },
  /** The checkpoint for `state`: crawling, or terminal once every tenant is
   * handed over. */
  checkpoint(
    state: Omit<CrawlingState, "source" | "version" | "scope" | "phase"> & {
      checksum?: string;
    },
    tenants: readonly UrgiisTenant[],
  ): UrgiisRunCursor {
    const { active, emitted, checksum: _checksum, ...rest } = state;
    void _checksum;
    const base = {
      ...rest,
      source: "urgiis",
      scope: tenantScope(tenants),
      completed: tenants.flatMap(
        (t) => rest.completed.find((c) => c.code === t.code) ?? [],
      ),
    };
    if (emitted < tenants.length)
      return crawling(
        { ...base, version: 3, phase: "crawling", emitted, active },
        tenants,
      );
    const terminal = UrgiisCursor.checkpoint(
      { ...base, version: 2, phase: "complete" },
      tenants,
    );
    if (terminal.phase !== "complete")
      throw new Error("IIS terminal checkpoint is not complete");
    return terminal;
  },
  parse,
  serialize(
    cursor: UrgiisRunCursor,
    tenants: readonly UrgiisTenant[] = URGIIS_TENANTS,
  ) {
    const wire = JSON.stringify(parse(cursor, tenants));
    if (new TextEncoder().encode(wire).byteLength > URGIIS_MAX_CURSOR_BYTES)
      throw new Error(
        "IIS checkpoint exceeds 16 MiB; preserve prior inventory",
      );
    return wire;
  },
  fromWire(raw: string, tenants: readonly UrgiisTenant[] = URGIIS_TENANTS) {
    if (new TextEncoder().encode(raw).byteLength > URGIIS_MAX_CURSOR_BYTES)
      throw new Error("IIS checkpoint wire exceeds 16 MiB");
    return parse(JSON.parse(raw), tenants);
  },
} as const;
