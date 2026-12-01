import { Effect, Schema } from "effect";
import { arioOwner, arioVehicle, decodeArioDirectory, decodeArioGroup } from "./ario.ts";
import { assessArioYard, splitArioWindow, type ArioWindow } from "./census.ts";
import {
  assessLegacyHit,
  decodeLegacyOwners,
  decodeLegacyPage,
  legacyAdditions,
  legacyDateEvidence,
  legacyOwners,
  legacyWindow,
  type LegacyOwner,
} from "./legacy.ts";
import {
  ARIO_CUSTOMER_YARDS,
  arioLocationCode,
  AUTORECYCLER_LOOKUP_PREFIX,
  type ArioCustomerYard,
} from "./yards.ts";

export type AutoRecyclerDocument =
  | { kind: "freshness" | "legacy"; before: string | null; asOf: number }
  | { kind: "organizations"; ids: readonly string[] }
  | { kind: "directory" }
  | {
      kind: "ranks";
      phase: "opening" | "continuation" | "closing";
      offset: number;
      yards: readonly ArioCustomerYard[];
    };

type Vehicle =
  | NonNullable<ReturnType<typeof arioVehicle>>
  | Extract<ReturnType<typeof assessLegacyHit>, { kind: "accepted" }>["vehicle"];

export interface AutoRecyclerRun {
  runId: string;
  asOf: number;
  previous: ReadonlyMap<string, number>;
  // All documents belong to this run. Repeated logical reads return the original
  // complete body. Every physical attempt must enter the shared admission authority.
  read: (request: AutoRecyclerDocument) => Promise<string>;
  saveWindow: (key: string, window: ArioWindow) => Promise<void>;
  readWindow: (key: string) => Promise<string>;
  // Private, idempotent staging. Reconciliation is authorized only by a completed verdict.
  stage: (
    key: string,
    vehicles: readonly Vehicle[],
    protectedVins: readonly string[],
  ) => Promise<void>;
}

class AutoRecyclerIncomplete extends Schema.TaggedError<AutoRecyclerIncomplete>()(
  "AutoRecyclerIncomplete",
  { message: Schema.String },
) {}

const isUuid = Schema.is(Schema.String.check(Schema.isUUID(4)));

async function traverse(
  input: AutoRecyclerRun,
  kind: "freshness" | "legacy",
  process: (hits: ReturnType<typeof legacyWindow>["hits"], ordinal: number) => Promise<void>,
) {
  let before: string | null = null;

  for (let ordinal = 0; ordinal < 1000; ordinal++) {
    const body = await input.read({ kind, before, asOf: input.asOf });
    const page = legacyWindow(decodeLegacyPage(JSON.parse(body)), before);
    await process(page.hits, ordinal);

    if (page.next === null) return;
    before = page.next;
  }

  throw new Error(
    "Legacy AutoRecycler traversal exceeded 1,000 pages before an empty terminal response",
  );
}

const windowKey = (run: string, slug: string, position: number | "closing") =>
  [run, "ario", slug, position].join("/");

async function captureArio(input: AutoRecyclerRun) {
  const directory = decodeArioDirectory(JSON.parse(await input.read({ kind: "directory" })));

  const owners = new Map(
    ARIO_CUSTOMER_YARDS.map((config) => [config.slug, arioOwner(config, directory)]),
  );

  const totals = new Map<string, number>();
  const changed = new Set<string>();
  let offset = 0;
  let closing = false;

  for (;;) {
    const yards = ARIO_CUSTOMER_YARDS.filter(
      (yard) =>
        !changed.has(yard.slug) &&
        (closing || offset === 0 || (totals.get(yard.slug) ?? 0) > offset),
    );

    const rank = closing ? 0 : offset;

    const body = await input.read({
      kind: "ranks",
      phase: closing ? "closing" : offset === 0 ? "opening" : "continuation",
      offset: rank,
      yards,
    });

    const group = decodeArioGroup(JSON.parse(body));

    for (const window of splitArioWindow(yards, rank, group)) {
      const { yard } = window;
      const total = totals.get(yard.slug);

      if (total !== undefined && window.total !== total) changed.add(yard.slug);
      else {
        totals.set(yard.slug, window.total);
        await input.saveWindow(
          windowKey(input.runId, yard.slug, closing ? "closing" : offset),
          window,
        );
      }
    }

    if (changed.size > Math.floor(ARIO_CUSTOMER_YARDS.length * 0.1))
      throw new Error("Ario changed more than 10% of registered yards");

    if (closing) return { totals, changed, owners };
    offset += 100;
    closing = ARIO_CUSTOMER_YARDS.every(
      (yard) => changed.has(yard.slug) || (totals.get(yard.slug) ?? Infinity) <= offset,
    );
  }
}

async function restore(
  input: AutoRecyclerRun,
  yard: ArioCustomerYard,
  position: number | "closing",
) {
  const raw = await input.readWindow(windowKey(input.runId, yard.slug, position));
  const group = decodeArioGroup(JSON.parse(raw));
  const window = splitArioWindow([yard], position === "closing" ? 0 : position, group)[0];

  if (!window) throw new Error("Missing saved Ario rank window");

  return window;
}

export function encodeArioWindow(window: ArioWindow) {
  const { yard, items, total } = window;

  return JSON.stringify({
    items,
    total,
    yards_meta: [
      {
        yard: yard.slug,
        returned: items.length,
        total_matching: total,
        truncated: window.offset + 100 < total,
        next_offset: window.offset + 100,
      },
    ],
  });
}

const customerCodes = new Set([
  ...ARIO_CUSTOMER_YARDS.map(arioLocationCode),
  AUTORECYCLER_LOOKUP_PREFIX + "1672882562847x152496749538181120",
  AUTORECYCLER_LOOKUP_PREFIX + "1727808874603x499378618447920300",
]);

export function runAutoRecyclerDay(input: AutoRecyclerRun) {
  return Effect.tryPromise({
    try: async () => {
      if (!isUuid(input.runId) || !Number.isSafeInteger(input.asOf) || input.asOf <= 0)
        throw new Error("Invalid AutoRecycler run identity or clock");
      const dates = new Map<string, number>();
      await traverse(input, "freshness", async (hits) => {
        legacyAdditions(dates, hits, input.asOf);
      });
      const ids = [...dates.keys()].sort();

      const owners = ids.length
        ? legacyOwners(
            ids,
            decodeLegacyOwners(JSON.parse(await input.read({ kind: "organizations", ids }))),
          )
        : new Map<string, LegacyOwner>();

      const eligible = new Set<string>();

      for (const [id, owner] of owners) {
        if (owner.kind === "direct") dates.delete(id);
        else eligible.add(AUTORECYCLER_LOOKUP_PREFIX + id);
      }

      const { totals, changed, owners: arioOwners } = await captureArio(input);
      const preserved = new Set<string>();
      const counts = new Map<string, number>();
      const seen = new Set<string>();
      let rejected = 0;
      let duplicates = 0;
      let excluded = 0;
      let newest = -Infinity;

      const stage = async (
        key: string,
        vehicles: readonly Vehicle[],
        protectedVins: readonly string[],
      ) => {
        const unique = [];

        for (const vehicle of vehicles) {
          if (seen.has(vehicle.vin)) {
            duplicates++;
            continue;
          }

          seen.add(vehicle.vin);
          counts.set(vehicle.locationCode, (counts.get(vehicle.locationCode) ?? 0) + 1);
          const date = Date.parse(vehicle.availableDate ?? "");

          if (Number.isFinite(date) && date <= input.asOf + 86400000)
            newest = Math.max(newest, date);
          unique.push(vehicle);
        }

        await input.stage(input.runId + "/" + key, unique, protectedVins);
      };

      for (const yard of ARIO_CUSTOMER_YARDS) {
        const code = arioLocationCode(yard);
        const geo = arioOwners.get(yard.slug);
        const total = totals.get(yard.slug);

        if (!geo || total === undefined)
          throw new Error("Missing Ario opening receipt: " + yard.slug);

        if (changed.has(yard.slug)) {
          eligible.delete(code);
          preserved.add(code);
          excluded += total;
          continue;
        }

        const windows = [];

        for (let offset = 0; offset < Math.max(total, 1); offset += 100)
          windows.push(await restore(input, yard, offset));
        const id = "legacyId" in yard ? yard.legacyId : null;

        const result = assessArioYard(
          yard,
          geo,
          windows,
          await restore(input, yard, "closing"),
          id ? (dates.get(id) ?? null) : null,
          input.asOf,
        );

        if (result.changed) changed.add(yard.slug);

        if (changed.size > Math.floor(ARIO_CUSTOMER_YARDS.length * 0.1))
          throw new Error("Ario closing drift exceeded 10% of yards");

        if (result.selection === "quarantined") preserved.add(code);

        if (result.selection === "ario" || result.selection === "legacy") eligible.add(code);
        else eligible.delete(code);

        if (result.selection !== "legacy" && id) dates.delete(id);
        rejected += result.rejected;
        duplicates += result.duplicates;
        excluded += result.excluded;
        await stage("ario/" + yard.slug, result.vehicles, []);
      }

      const dateEvidence = new Map<string, boolean>();

      const legacyEligible = new Set(
        [...dates.keys()].map((id) => AUTORECYCLER_LOOKUP_PREFIX + id),
      );

      for (const code of preserved) legacyEligible.delete(code);
      await traverse(input, "legacy", async (hits, ordinal) => {
        const batch = [];
        const protectedVins = [];

        for (const hit of hits) {
          legacyDateEvidence(dateEvidence, hit, owners);
          const result = assessLegacyHit(hit, owners, legacyEligible);

          if (result.kind === "accepted") batch.push(result.vehicle);
          else if (result.kind === "rejected") {
            rejected++;

            if (result.vin) protectedVins.push(result.vin);
          } else {
            excluded++;

            if (result.kind === "protected") protectedVins.push(result.vin);
          }
        }

        await stage("legacy/" + ordinal, batch, protectedVins);
      });
      const undated = [...dateEvidence].flatMap(([code, dated]) => (dated ? [] : [code]));

      if (
        undated.length > Math.floor(dateEvidence.size * 0.1) ||
        undated.some((code) => eligible.has(code))
      )
        throw new Error("Legacy AutoRecycler date evidence is insufficient for retirement");

      for (const code of undated) preserved.add(code);
      let previousCustomers = 0;
      let stale = 0;

      for (const [code, previous] of input.previous) {
        if (!Number.isSafeInteger(previous) || previous < 0)
          throw new Error("Invalid AutoRecycler previous publication count");

        if (preserved.has(code)) continue;

        if (eligible.has(code) || customerCodes.has(code)) {
          previousCustomers += previous;

          if (!eligible.has(code)) stale += previous;
        }

        if (eligible.has(code) && (counts.get(code) ?? 0) < previous * 0.5)
          throw new Error("AutoRecycler yard fell below half its previous publication: " + code);
      }

      const observed = seen.size + duplicates + rejected;

      if (
        stale > previousCustomers * 0.5 ||
        seen.size < 100 ||
        rejected > observed * 0.1 ||
        duplicates > observed * 0.25 ||
        (newest !== -Infinity && input.asOf - newest > 30 * 86400000)
      )
        throw new Error("AutoRecycler source failed publication guards");

      return {
        runId: input.runId,
        asOf: input.asOf,
        eligible: [...eligible],
        preserved: [...preserved],
        counts: Object.fromEntries(counts),
        vehicles: seen.size,
        rejected,
        duplicates,
        excluded,
      };
    },
    catch: (cause) =>
      new AutoRecyclerIncomplete({
        message:
          cause instanceof Error
            ? cause.message
            : "AutoRecycler census failed; inspect the run receipts",
      }),
  });
}
