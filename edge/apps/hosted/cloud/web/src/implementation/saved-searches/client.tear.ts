import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { SavedSearchState } from "@junkyard-index/search/saved-search";
import {
  fetchSavedSearchesClient,
  invalidateSavedSearchesCache,
  readCachedSaved,
  type SavedSearchLoad,
} from "./client.ts";

interface PendingRequest {
  readonly id: number;
  readonly snapshotNames: readonly string[];
  readonly signedOut: boolean;
  readonly resolve: (response: Response) => void;
  ownerPromise?: Promise<SavedSearchLoad>;
}

interface CacheHarness {
  readonly pending: PendingRequest[];
  readonly serverNames: string[];
  signedOut: boolean;
  nextReqId: number;
  readonly inFlightPromises: Promise<SavedSearchLoad>[];
}

type Act =
  | { readonly op: "start_read"; readonly force: boolean }
  | { readonly op: "mutate_add"; readonly name: string }
  | { readonly op: "sign_out_401" }
  | { readonly op: "deliver"; readonly reqIndex: number };

interface Snap {
  readonly cachedNames: readonly string[] | null;
  readonly serverNames: readonly string[];
  readonly signedOut: boolean;
  readonly pendingCount: number;
}

function makeStatePayload(names: readonly string[]): SavedSearchState {
  return {
    owner: "candidate",
    tier: "full",
    discordReady: true,
    searches: names.map((name, idx) => ({
      id: `ss-${idx}-${name}`,
      name,
      query: name,
      filters: {},
      emailAlertsEnabled: true,
      discordAlertsEnabled: false,
    })),
  };
}

let activeHarness: CacheHarness | null = null;
let originalFetch: typeof globalThis.fetch | null = null;

function ensureBrowserEnvAndFetch() {
  if (!("document" in globalThis)) {
    Object.defineProperty(globalThis, "document", {
      value: {},
      configurable: true,
      writable: true,
    });
  }

  if (!originalFetch) {
    originalFetch = globalThis.fetch;
  }

  globalThis.fetch = Object.assign(
    (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const h = activeHarness;

      if (!h) {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "closed" }), { status: 500 }),
        );
      }

      const id = ++h.nextReqId;
      const snapshotNames = [...h.serverNames];
      const signedOut = h.signedOut;

      return new Promise<Response>((resolve) => {
        h.pending.push({ id, snapshotNames, signedOut, resolve });
      });
    },
    { preconnect: originalFetch.preconnect },
  );
}

async function applyAction(h: CacheHarness, action: Act): Promise<void> {
  if (action.op === "start_read") {
    const beforePending = h.pending.length;
    const p = fetchSavedSearchesClient(action.force);
    h.inFlightPromises.push(p);

    // Flush microtasks so fetch() registers into h.pending if a network call started.
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }

    const newest = h.pending.at(-1);

    if (h.pending.length > beforePending && newest) {
      newest.ownerPromise = p;
    }

    return;
  }

  if (action.op === "mutate_add") {
    h.signedOut = false;
    h.serverNames.push(action.name);
    invalidateSavedSearchesCache();

    return;
  }

  if (action.op === "sign_out_401") {
    h.signedOut = true;
    invalidateSavedSearchesCache();

    return;
  }

  const req = h.pending.splice(action.reqIndex, 1)[0];

  if (!req) return;

  const status = req.signedOut ? 401 : 200;

  const body = req.signedOut
    ? JSON.stringify({ message: "Sign in required." })
    : JSON.stringify(makeStatePayload(req.snapshotNames));

  req.resolve(new Response(body, { status, headers: { "content-type": "application/json" } }));

  if (req.ownerPromise) {
    await req.ownerPromise;
  }
}

const cacheHost = host<CacheHarness, Act, void, Snap>({
  open() {
    ensureBrowserEnvAndFetch();
    invalidateSavedSearchesCache();

    const harness: CacheHarness = {
      pending: [],
      serverNames: ["Civic"],
      signedOut: false,
      nextReqId: 0,
      inFlightPromises: [],
    };

    activeHarness = harness;

    return harness;
  },
  async close(h) {
    for (const req of h.pending.splice(0)) {
      req.resolve(new Response(JSON.stringify({ message: "closed" }), { status: 401 }));
    }

    await Promise.allSettled(h.inFlightPromises);
    invalidateSavedSearchesCache();
    activeHarness = null;
  },
  act: applyAction,
  round: (h, actions) => Promise.all(actions.map((a) => applyAction(h, a))),
  observe(h): Snap {
    const cached = readCachedSaved();

    const cachedNames =
      cached?.kind === "ready" && cached.value.owner === "candidate"
        ? cached.value.searches.map((item) => item.name)
        : null;

    return {
      cachedNames,
      serverNames: [...h.serverNames],
      signedOut: h.signedOut,
      pendingCount: h.pending.length,
    };
  },
});

export default test<Act, undefined, { cache: typeof cacheHost }>({
  id: "saved-searches-client-cache",
  maxSteps: 14,
  concurrency: 2,
  hosts: { cache: cacheHost },
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.cache;

    const out: Choice<Act>[] = [
      choice<Act>({ op: "start_read", force: false }, 3),
      choice<Act>({ op: "start_read", force: true }, 2),
      choice<Act>({ op: "mutate_add", name: `Search-${w.step}` }, 3),
      choice<Act>({ op: "sign_out_401" }, 2),
    ];

    for (let i = 0; i < snap.pendingCount; i += 1) {
      out.push(choice<Act>({ op: "deliver", reqIndex: i }, 4));
    }

    return out;
  },
  act(w, a) {
    w.hosts.cache.send(a);
  },
  check(w) {
    const snap = w.snapshots.cache;

    // 1. After sign-out (401), a stale in-flight 200 response must NEVER repopulate cachedSaved!
    if (snap.signedOut) {
      assert(
        snap.cachedNames === null,
        "no-cache-after-sign-out",
        `stale cachedSaved persisted after sign-out: ${JSON.stringify(snap.cachedNames)}`,
      );
      w.collect("checked-signed-out");
    }

    // 2. If cachedSaved is populated, it must NEVER contain a stale pre-mutation snapshot!
    if (snap.cachedNames !== null) {
      assert(
        snap.cachedNames.length === snap.serverNames.length &&
          snap.cachedNames.every((name, idx) => name === snap.serverNames[idx]),
        "cache-never-clobbered-by-stale-read",
        `cachedSaved=${JSON.stringify(snap.cachedNames)} clobbered newer server state=${JSON.stringify(snap.serverNames)}`,
      );
      w.collect("cache-fresh");
    }
  },
});
