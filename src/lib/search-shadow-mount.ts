import type { SearchResponses } from "algoliasearch/lite";
import type { ShadowSubmission } from "./search-shadow-batch";

export const MOUNT_GRACE_MS = 3000;

type Vehicle = { vin: string; id: string };
export type ObserveCards = (grid: HTMLElement, vehicles: Vehicle[]) => void;
type MountedPage = {
  trusted: boolean;
  first: number;
  page: number;
  size: number;
  vins: string[];
  positions: Set<number>;
  limit?: 24 | null;
};
type SearchCall = {
  generation: symbol | null;
  valid: boolean;
  sent: boolean;
  until: number;
  resultCount: number;
  pages: Map<number, MountedPage>;
};

const source = Symbol("physical search hit");
class Slot {
  constructor(
    readonly call: SearchCall,
    readonly page: MountedPage,
    readonly index: number,
  ) {}
}

export function createMountObserver(current: () => symbol | null) {
  const running = new Set<SearchCall>();
  const models = new WeakMap<Vehicle, Slot>();
  let latest: SearchCall | undefined;

  async function search<T>(
    generation: symbol | null,
    send: () => Promise<SearchResponses<T>>,
  ) {
    const call: SearchCall = {
      generation,
      valid: generation !== null && running.size === 0,
      sent: false,
      until: 0,
      resultCount: 0,
      pages: new Map(),
    };
    for (const other of running) other.valid = false;
    latest = call;
    running.add(call);
    try {
      const response = await send();
      if (!call.valid || !call.sent || current() !== generation)
        return response;
      try {
        const results = response.results;
        if (
          results.length > 64 ||
          results.reduce((n, r) => n + ("hits" in r ? r.hits.length : 0), 0) >
            1000
        )
          return response;
        call.until = performance.now() + MOUNT_GRACE_MS;
        call.resultCount = results.length;
        return {
          ...response,
          results: results.map((result, ordinal) => {
            if (
              !("hits" in result) ||
              result.page === undefined ||
              result.hitsPerPage === undefined
            )
              return result;
            const page: MountedPage = {
              trusted: false,
              page: result.page,
              size: result.hitsPerPage,
              first: result.page * result.hitsPerPage,
              vins: result.hits.map((h) => h.objectID),
              positions: new Set(),
            };
            call.pages.set(ordinal, page);
            // InstantSearch copies hits with object spread. JSON hydration, the SDK
            // cache and tab storage never receive these local markers.
            return {
              ...result,
              hits: result.hits.map((hit, index) => ({
                ...hit,
                [source]: new Slot(call, page, index),
              })),
            };
          }),
        };
      } catch {
        call.valid = false;
        return response;
      }
    } finally {
      running.delete(call);
      if (!call.sent && latest === call) latest = undefined;
    }
  }

  function dispatched(generation: symbol | null) {
    const call = latest;
    if (!call || !running.has(call)) return;
    if (call.sent || generation !== call.generation) call.valid = false;
    call.sent = true;
    return (report: ShadowSubmission) => {
      if (latest === call) latest = undefined;
      try {
        if (
          !call.valid ||
          !call.generation ||
          current() !== call.generation ||
          report.kind !== "paired" ||
          report.batchSize !== call.resultCount
        )
          return report;
        const pages = report.pages.map((p) => {
          const seen = call.pages.get(p.ordinal);
          if (
            !seen ||
            seen.page !== p.effectivePage ||
            seen.size !== p.effectiveHitsPerPage ||
            seen.vins.length !== p.orderedVins.length ||
            !p.orderedVins.every((vin, i) => vin === seen.vins[i])
          )
            return p;
          seen.trusted = true;
          if (seen.limit === undefined || seen.positions.size === 0) return p;
          return {
            ...p,
            mounted: {
              visibleLimit: seen.limit,
              positions: [...seen.positions].sort((a, b) => a - b),
            },
          };
        });
        return { ...report, pages };
      } finally {
        call.valid = false;
        call.pages.clear();
      }
    };
  }

  function slotOf(hit: object | undefined) {
    return hit && source in hit && hit[source] instanceof Slot
      ? hit[source]
      : undefined;
  }

  function capturePage(
    currentHits: object[],
    accumulated: object[],
    limit: 24 | null | undefined,
  ): ObserveCards | undefined {
    const call = latest;
    const page = slotOf(currentHits[0])?.page;
    if (
      limit === undefined ||
      !call?.valid ||
      current() !== call.generation ||
      !page ||
      page.vins.length !== currentHits.length ||
      !currentHits.every((hit, index) => {
        const slot = slotOf(hit);
        return (
          slot?.call === call &&
          slot.page === page &&
          slot.index === index &&
          slotOf(accumulated[page.first + index]) === slot
        );
      })
    )
      return;
    return (grid, vehicles) => committed(grid, vehicles, limit, call, page);
  }

  function mapHit(hit: object, vehicle: Vehicle) {
    const slot = slotOf(hit);
    if (slot) models.set(vehicle, slot);
  }

  function committed(
    grid: HTMLElement,
    vehicles: Vehicle[],
    limit: 24 | null,
    call: SearchCall,
    page: MountedPage,
  ) {
    if (
      vehicles.length > 1000 ||
      !grid.isConnected ||
      performance.now() > call.until ||
      call !== latest ||
      !call.valid ||
      !call.sent ||
      current() !== call.generation
    )
      return;
    const origins = new Map<number, MountedPage>();
    for (const [index, vehicle] of vehicles.entries()) {
      const slot = models.get(vehicle);
      if (
        !slot ||
        (slot.call !== call && !slot.page.trusted) ||
        slot.call.generation !== call.generation ||
        vehicle.id !== vehicle.vin ||
        index !== slot.page.first + slot.index ||
        slot.page.vins[slot.index] !== vehicle.vin
      )
        return;
      const origin = origins.get(slot.page.page);
      if (origin && origin !== slot.page) return;
      origins.set(slot.page.page, slot.page);
    }
    const eligible: number[] = [];
    let prior = -1;
    for (const cell of grid.querySelectorAll("dd[data-search-slot]")) {
      const raw = cell.getAttribute("data-search-slot");
      if (!raw || !/^\d+$/.test(raw)) return;
      const index = Number(raw),
        vehicle = vehicles[index];
      if (
        index <= prior ||
        !vehicle ||
        cell.textContent !== vehicle.vin ||
        vehicle.vin !== vehicle.id
      )
        return;
      prior = index;
      const slot = models.get(vehicle);
      if (!slot || slot.call !== call || slot.page !== page) continue;
      if (
        !cell.closest("article") ||
        typeof cell.checkVisibility !== "function" ||
        !cell.checkVisibility({
          checkOpacity: true,
          checkVisibilityCSS: true,
        }) ||
        cell.getClientRects().length === 0
      )
        continue;
      if (limit !== null && (slot.page.page !== 0 || index >= limit)) return;
      if (slot.page.limit !== undefined && slot.page.limit !== limit) {
        call.valid = false;
        return;
      }
      eligible.push(slot.index);
    }
    if (eligible.length > 0) {
      page.limit = limit;
      for (const position of eligible) page.positions.add(position);
    }
  }
  return { search, dispatched, capturePage, mapHit };
}
