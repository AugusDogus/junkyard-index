import type { ChesterfieldRateJournal } from "./chesterfield-rate.ts";

export type Journal = typeof ChesterfieldRateJournal.Type;

export type Attempt = Journal["attempts"][number];

type Writer = Journal["writers"][number];

export type Run = Writer["runs"][number];

export const dayMs = 86_400_000;
export const yards = ["Richmond", "Fort Lee", "Southside"] as const;
export const uuid = (n: number) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
export const digest = (n: number) => n.toString(16).padStart(64, "0");
export const baselineDay = "2026-11-30";
export const combinedDay = "2026-12-01";

export function journal(utcDay: string): Journal {
  const parallel = utcDay === combinedDay;
  const start = Date.parse(utcDay + "T00:00:00Z");
  const first = parallel ? 100 : 0;
  const runId = uuid(first + 1);

  const donors = yards.map((yard, i) => ({
    urlSha256: digest(i + 1),
    yard,
    stock: String(100000 + i),
  }));

  const attempts: Attempt[] = [];

  function add(extra: Partial<Attempt>) {
    const ordinal = attempts.length;
    const sentAtMs = start + (ordinal + 1) * 2_000;

    const row: Attempt = {
      id: uuid(first + 10 + ordinal),
      runId,
      ordinal,
      utcDay,
      sentAtMs,
      finishedAtMs: sentAtMs + 100,
      host: "chesterfieldauto.com",
      path: "/search-our-inventory-by-location",
      method: "POST",
      urlSha256: digest(10 + ordinal),
      redirectFrom: null,
      outcome: { kind: "response", status: 200, locationSha256: null },
      ...extra,
    };

    attempts.push(row);

    return row;
  }

  add({});

  for (const [i, donor] of donors.entries()) {
    const locationSha256 = digest(20 + i);

    const hop = add({
      host: "api.yardsmartapp.com",
      method: "GET",
      path: "other",
      urlSha256: donor.urlSha256,
      outcome: { kind: "response", status: 302, locationSha256 },
    });

    add({
      host: "cap-uploads-production.s3.amazonaws.com",
      method: "GET",
      path: "other",
      urlSha256: locationSha256,
      redirectFrom: hop.id,
    });
  }

  const photoStoreSend = add({
    host: "vercel.com",
    method: "GET",
    path: "other",
    outcome: { kind: "response", status: 404, locationSha256: null },
  });

  const run: Run = {
    id: runId,
    openedAtMs: start,
    closedAtMs: start + 60_000,
    chargedAttempts: attempts.length,
    donors,
    storeAttemptIds: [photoStoreSend.id],
  };

  const writer: Writer = {
    stack: "vercel",
    fromMs: start,
    untilMs: start + dayMs,
    closedAtMs: start + dayMs,
    chargedAttempts: attempts.length,
    runs: [run],
  };

  const writers: Writer[] = [writer];

  if (parallel)
    writers.push({
      ...writer,
      stack: "cloudflare",
      chargedAttempts: 0,
      runs: [{ ...run, id: uuid(first + 2), chargedAttempts: 0, donors: [], storeAttemptIds: [] }],
    });

  return { source: "chesterfield", utcDay, attempts, writers };
}
