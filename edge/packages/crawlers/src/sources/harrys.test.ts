import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { EngineCursorEnvelope } from "../engine/progress.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { HARRYS_SOURCE } from "./harrys.ts";

function validVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1G1ZB5ST";
  const suffix8 = `LF${String(100000 + seq).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;

  return `${prefix8}${rem === 10 ? "X" : String(rem)}${suffix8}`;
}

const contactHtml = `<!doctype html><html><body>
  <div class="awb-tab-pane-inner">Our Allentown Yard 1510 East Jonathan Street Allentown, PA 610-433-9901</div>
  <div class="awb-tab-pane-inner">Our Hazle Township Yard 1010 Winters Avenue Hazle Township, PA 570-459-9901</div>
  <div class="awb-tab-pane-inner">Our Pennsburg Yard 2557 Geryville Pike Pennsburg, PA 215-541-9950</div>
</body></html>`;

function makeSucuriChallengeHtml(idHex: string, valPart1: string, valPart2: string): string {
  const inner = `a='${valPart1}' + '${valPart2}';document.cookie='sucuri_cloudproxy_uuid_${idHex}' + String.fromCharCode(61) + a + ';path=/;max-age=86400;SameSite=Lax;Secure'; location.reload();`;

  return `<html><script>S='${btoa(inner)}';</script></html>`;
}

const sucuriChallengeHtml = makeSucuriChallengeHtml(
  "123456789",
  "0123456789abcdef",
  "0123456789abcdef",
);

const sucuriChallengeHtml2 = makeSucuriChallengeHtml(
  "abcdef012",
  "fedcba9876543210",
  "fedcba9876543210",
);

function harrysUrl(index: number) {
  return `https://wegotused.com/our-inventory/?inv[yard]=all&inv[make]=&inv[model]=&inv[manufacturer]=&inv[year]=&inv[part]=&inv[page]=${index}&inv[sort][yard_date]=0&inv[sort][yard_city]=1`;
}

function makeListingPage(
  index: number,
  total: number,
  rows: readonly {
    readonly id: number;
    readonly yard: string;
    readonly year: string;
    readonly vin: string;
  }[],
) {
  const start = index * 15 + 1;
  const end = Math.min((index + 1) * 15, total);
  const prevLink = index > 0 ? `<a id="_prev" href="${harrysUrl(index - 1)}">&laquo;</a>` : "";

  const nextLink =
    (index + 1) * 15 < total ? `<a id="_next" href="${harrysUrl(index + 1)}">&raquo;</a>` : "";

  const trs = rows
    .map(
      (r) =>
        `<tr><td>${r.yard}</td><td>${r.year}</td><td>FORD</td><td>FOCUS</td><td>FORD</td><td>RED</td><td>12/23/2026</td><td>12</td><td>${r.vin}</td><td><a href="/inventory-item/item-${r.id}">Info</a></td></tr>`,
    )
    .join("");

  return `<!doctype html><html><body>
    <div ng-repeat="row in ['ALL', 'ALLENTOWN', 'PENNSBURG', 'HAZLE TOWNSHIP'] track by $index"></div>
    <div id="_results">
      <p>Showing ${start} to ${end} of ${total} records</p>
      <table>
        <thead><tr><th>Yard City</th><th>Year</th><th>Make</th><th>Model</th><th>Manufacturer</th><th>Color</th><th>Yard Date</th><th>Row</th><th>VIN</th><th></th></tr></thead>
        <tbody>${trs}</tbody>
      </table>
      ${prevLink}${nextLink}
    </div>
  </body></html>`;
}

function makeFullThreeYardRows(extraAccepted = 0) {
  const allRows: { id: number; yard: string; year: string; vin: string }[] = [];
  let seq = 1;

  for (let i = 0; i < 180; i += 1) {
    allRows.push({ id: seq, yard: "ALLENTOWN", year: "2016", vin: validVin(seq) });
    seq += 1;
  }

  for (let i = 0; i < 912 + extraAccepted; i += 1) {
    allRows.push({ id: seq, yard: "HAZLE TOWNSHIP", year: "2016", vin: validVin(seq) });
    seq += 1;
  }

  for (let i = 0; i < 283; i += 1) {
    allRows.push({ id: seq, yard: "PENNSBURG", year: "2016", vin: validVin(seq) });
    seq += 1;
  }

  allRows.push(
    { id: seq++, yard: "HAZLE TOWNSHIP", year: "1901", vin: validVin(9990) },
    { id: seq++, yard: "HAZLE TOWNSHIP", year: "1975", vin: "N33DV1N" },
  );

  return allRows;
}

describe("HARRYS_SOURCE", () => {
  test("solves Sucuri HTTP 307 challenge transiently, emits Mozilla/5.0 + no-cache, and never writes cookie secret to cursor", async () => {
    const allRows = makeFullThreeYardRows();
    const total = allRows.length;
    const totalPages = Math.ceil(total / 15);

    const pages: RecordedRun["pages"][number][] = [
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-unit-1",
          request: { method: "GET", url: "https://wegotused.com/contact/" },
          response: {
            status: 307,
            finalUrl: "https://wegotused.com/contact/",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: sucuriChallengeHtml,
      },
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-unit-1",
          request: { method: "GET", url: "https://wegotused.com/contact/" },
          response: {
            status: 200,
            finalUrl: "https://wegotused.com/contact/",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: contactHtml,
      },
    ];

    for (let p = 0; p < totalPages; p += 1) {
      pages.push({
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-unit-1",
          request: { method: "GET", url: harrysUrl(p) },
          response: {
            status: 200,
            finalUrl: harrysUrl(p),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeListingPage(p, total, allRows.slice(p * 15, (p + 1) * 15)),
      });
    }

    const seenCookies: (string | null)[] = [];
    const seenUa = new Set<string | null>();
    const seenCc = new Set<string | null>();

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: HARRYS_SOURCE,
        recording: { source: "harrys", day: "2026-12-29", runId: "harrys-unit-1", pages },
        wrapFetch: (base) => async (input, init) => {
          const headers = new Headers(init?.headers);
          seenCookies.push(headers.get("cookie"));
          seenUa.add(headers.get("user-agent"));
          seenCc.add(headers.get("cache-control"));

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.chunksExecuted).toBeGreaterThan(1);
    expect(res.vehicles).toHaveLength(1375);
    expect(res.rejectedDetails).toHaveLength(2);
    expect(seenCookies[0]).toBeNull();
    expect(seenCookies[1]).toBe(
      "sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    );
    expect(seenCookies[2]).toBe(
      "sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    );
    // Chunk 2 starts fresh without any persisted cookie from Chunk 1.
    expect(seenCookies[50]).toBeNull();
    expect([...seenUa]).toEqual(["Mozilla/5.0"]);
    expect([...seenCc]).toEqual(["no-cache"]);

    // Verify zero Sucuri cookie secret exists in any serialized cursor stored in partStore.
    const cursorKeys = res.partStore.keys().filter((k) => k.includes("cursor"));
    expect(cursorKeys.length).toBeGreaterThan(0);

    for (const key of cursorKeys) {
      const raw = await Effect.runPromise(res.partStore.getBytes(key));
      expect(raw).not.toBeNull();

      if (raw !== null) {
        const text =
          raw[0] === 0x1f && raw[1] === 0x8b
            ? new TextDecoder().decode(gunzipSync(raw))
            : new TextDecoder().decode(raw);

        expect(text).not.toContain("sucuri_cloudproxy_uuid_");
        expect(text).not.toContain("0123456789abcdef0123456789abcdef");
      }
    }
  });

  test("clears stale Sucuri cookie on HTTP 403 and recovers cleanly with fresh challenge", async () => {
    const allRows = makeFullThreeYardRows();
    const total = allRows.length;
    const totalPages = Math.ceil(total / 15);

    const pages: RecordedRun["pages"][number][] = [
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: "https://wegotused.com/contact/" },
          response: {
            status: 307,
            finalUrl: "https://wegotused.com/contact/",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: sucuriChallengeHtml,
      },
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: "https://wegotused.com/contact/" },
          response: {
            status: 200,
            finalUrl: "https://wegotused.com/contact/",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: contactHtml,
      },
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: harrysUrl(0) },
          response: {
            status: 200,
            finalUrl: harrysUrl(0),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeListingPage(0, total, allRows.slice(0, 15)),
      },
      // Page 1 returns 403 for the stale cookie, then 307 fresh challenge without cookie, then 200 with fresh cookie.
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: harrysUrl(1) },
          response: {
            status: 403,
            finalUrl: harrysUrl(1),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: "<html><body>Forbidden</body></html>",
      },
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: harrysUrl(1) },
          response: {
            status: 307,
            finalUrl: harrysUrl(1),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: sucuriChallengeHtml2,
      },
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: harrysUrl(1) },
          response: {
            status: 200,
            finalUrl: harrysUrl(1),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeListingPage(1, total, allRows.slice(15, 30)),
      },
    ];

    for (let p = 2; p < totalPages; p += 1) {
      pages.push({
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-403-recover",
          request: { method: "GET", url: harrysUrl(p) },
          response: {
            status: 200,
            finalUrl: harrysUrl(p),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeListingPage(p, total, allRows.slice(p * 15, (p + 1) * 15)),
      });
    }

    const seenCookies: (string | null)[] = [];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: HARRYS_SOURCE,
        recording: { source: "harrys", day: "2026-12-29", runId: "harrys-403-recover", pages },
        wrapFetch: (base) => async (input, init) => {
          seenCookies.push(new Headers(init?.headers).get("cookie"));

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1375);
    // Request 3 (page 1 first try) sent stale cookie and got 403; Request 4 cleared cookie (null) and got 307; Request 5 sent fresh cookie!
    expect(seenCookies[3]).toBe(
      "sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    );
    expect(seenCookies[4]).toBeNull();
    expect(seenCookies[5]).toBe(
      "sucuri_cloudproxy_uuid_abcdef012=fedcba9876543210fedcba9876543210",
    );
    expect(seenCookies[6]).toBe(
      "sucuri_cloudproxy_uuid_abcdef012=fedcba9876543210fedcba9876543210",
    );
  });

  test("fails closed cleanly on mid-crawl total change and resets cursor so next attempt restarts from page 0 without wedging", async () => {
    const initialRows = makeFullThreeYardRows(0);
    const updatedRows = makeFullThreeYardRows(1);
    const initialTotal = initialRows.length;
    const updatedTotal = updatedRows.length;

    let shifted = false;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === "https://wegotused.com/contact/") {
        return new Response(contactHtml, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      const pageParam = new URL(url).searchParams.get("inv[page]");
      const pageIdx = Number(pageParam);

      // On first attempt: page 0 returns initialTotal, page 1 shifts to updatedTotal.
      if (!shifted && pageIdx === 0) {
        return new Response(makeListingPage(0, initialTotal, initialRows.slice(0, 15)), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      shifted = true;

      return new Response(
        makeListingPage(pageIdx, updatedTotal, updatedRows.slice(pageIdx * 15, (pageIdx + 1) * 15)),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    });

    const partStore = createInMemoryPartStore();
    const t0 = Date.parse("2026-12-29T06:00:00.000Z");

    const firstAttempt = await Effect.runPromise(
      runEngineChunk({
        definition: HARRYS_SOURCE,
        day: "2026-12-29",
        runId: "harrys-total-shift",
        cursor: null,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => t0,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(firstAttempt)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(firstAttempt)) return;

    expect(firstAttempt.outcomes).toHaveLength(3);
    expect(firstAttempt.outcomes.every((o) => VerifiedYardOutcomes.$is("KeptYard")(o))).toBe(true);
    expect(firstAttempt.cursor).not.toBeNull();

    // Resuming from the returned cursor restarts cleanly from owner/page 0 with the new total.
    let cursor = firstAttempt.cursor;
    let finalOutcome: ChunkRunOutcome = firstAttempt;

    for (let chunk = 0; chunk < 10; chunk += 1) {
      finalOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: HARRYS_SOURCE,
          day: "2026-12-29",
          runId: "harrys-total-shift",
          cursor,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => t0 + (chunk + 1) * 1_000,
          sleep: () => Effect.void,
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(finalOutcome)) {
        cursor = finalOutcome.cursor;
        continue;
      }

      break;
    }

    expect(ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(finalOutcome)) {
      expect(finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o))).toBe(
        true,
      );
      expect(finalOutcome.counts.accepted).toBe(1376);
    }
  });

  test("recovers across chunk boundaries when 307 lands on the last request of chunk 1, after 3x 503 on owner/page 0 retry, and when retry hits 403 at chunk 2 start", async () => {
    const allRows = makeFullThreeYardRows();
    const total = allRows.length;

    const runAllChunks = async (
      runId: string,
      fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>,
    ) => {
      const partStore = createInMemoryPartStore();
      const http = createHttpTransportAdapter(fetchImpl);
      let clockMs = Date.parse("2026-12-29T06:00:00.000Z");
      let cursor: EngineCursorEnvelope | null = null;
      let chunks = 0;

      for (;;) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: HARRYS_SOURCE,
            day: "2026-12-29",
            runId,
            cursor,
            partStore,
            transports: { adapters: new Map([["http", http]]) },
            now: () => clockMs,
            sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          }),
        );

        chunks += 1;

        if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
          continue;
        }

        if (ChunkRunOutcome.$is("Defer")(out)) {
          cursor = out.cursor;
          clockMs += out.deferMs;
          continue;
        }

        if (ChunkRunOutcome.$is("RetryLater")(out)) {
          cursor = out.cursor;
          clockMs += out.retryAfterMs;
          continue;
        }

        return { out, chunks };
      }
    };

    // (a) 307 lands on the 50th request of chunk 1 (page 48), so its retry executes at the start of chunk 2 without a cookie and gets challenged again.
    let page48Attempts = 0;
    const page48Cookies: (string | null)[] = [];

    const caseA = await runAllChunks("harrys-chunk-boundary-307", async (input, init) => {
      const url = input instanceof URL ? input.href : input;
      const cookie = new Headers(init?.headers).get("cookie");

      if (url === "https://wegotused.com/contact/") {
        return new Response(contactHtml, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      const pageIdx = Number(new URL(url).searchParams.get("inv[page]"));

      if (pageIdx === 48) {
        page48Attempts += 1;
        page48Cookies.push(cookie);

        // Request 50 of chunk 1 (no cookie) -> 307; Request 1 of chunk 2 (no cookie) -> 307; Request 2 of chunk 2 (fresh cookie) -> 200.
        if (cookie === null) {
          return new Response(sucuriChallengeHtml2, {
            status: 307,
            headers: { "content-type": "text/html" },
          });
        }
      }

      return new Response(
        makeListingPage(pageIdx, total, allRows.slice(pageIdx * 15, (pageIdx + 1) * 15)),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    });

    expect(ChunkRunOutcome.$is("Complete")(caseA.out)).toBe(true);
    expect(page48Attempts).toBe(3);
    expect(page48Cookies).toEqual([
      null,
      null,
      "sucuri_cloudproxy_uuid_abcdef012=fedcba9876543210fedcba9876543210",
    ]);

    if (ChunkRunOutcome.$is("Complete")(caseA.out)) {
      expect(caseA.out.counts.accepted).toBe(1375);
    }

    // (b) Owner page AND page 0 :c1:r0 retries hit 503 three times in chunk 1, then recover cleanly in a new chunk after solving 307 again.
    let owner503Remaining = 3;
    let page0503Remaining = 3;

    const caseB = await runAllChunks("harrys-503-chunk-resume", async (input, init) => {
      const url = input instanceof URL ? input.href : input;
      const cookie = new Headers(init?.headers).get("cookie");

      if (cookie === null) {
        return new Response(sucuriChallengeHtml, {
          status: 307,
          headers: { "content-type": "text/html" },
        });
      }

      if (url === "https://wegotused.com/contact/") {
        if (owner503Remaining > 0) {
          owner503Remaining -= 1;

          return new Response("<html><body>Service Unavailable</body></html>", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }

        return new Response(contactHtml, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      const pageIdx = Number(new URL(url).searchParams.get("inv[page]"));

      if (pageIdx === 0 && page0503Remaining > 0) {
        page0503Remaining -= 1;

        return new Response("<html><body>Service Unavailable</body></html>", {
          status: 503,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response(
        makeListingPage(pageIdx, total, allRows.slice(pageIdx * 15, (pageIdx + 1) * 15)),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    });

    expect(ChunkRunOutcome.$is("Complete")(caseB.out)).toBe(true);
    expect(owner503Remaining).toBe(0);
    expect(page0503Remaining).toBe(0);

    if (ChunkRunOutcome.$is("Complete")(caseB.out)) {
      expect(caseB.out.counts.accepted).toBe(1375);
    }

    // (c) 307 retry queued at end of chunk 1 hits HTTP 403 at chunk 2 start, then recovers cleanly via fresh challenge.
    let page48Stage = 0;

    const caseC = await runAllChunks("harrys-chunk2-403-recover", async (input, init) => {
      const url = input instanceof URL ? input.href : input;
      const cookie = new Headers(init?.headers).get("cookie");

      if (url === "https://wegotused.com/contact/") {
        return new Response(contactHtml, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      const pageIdx = Number(new URL(url).searchParams.get("inv[page]"));

      if (pageIdx === 48) {
        page48Stage += 1;

        // Stage 1 (req 50 of chunk 1): 307 -> queues :c1:r0 for chunk 2.
        if (page48Stage === 1) {
          return new Response(sucuriChallengeHtml, {
            status: 307,
            headers: { "content-type": "text/html" },
          });
        }

        // Stage 2 (req 1 of chunk 2, no cookie): 403 -> clears/retries :c1:r1.
        if (page48Stage === 2) {
          expect(cookie).toBeNull();

          return new Response("<html><body>Forbidden</body></html>", {
            status: 403,
            headers: { "content-type": "text/html" },
          });
        }

        // Stage 3 (:c1:r1, no cookie): fresh 307 challenge -> solves cookie and queues :c2:r1.
        if (page48Stage === 3) {
          expect(cookie).toBeNull();

          return new Response(sucuriChallengeHtml2, {
            status: 307,
            headers: { "content-type": "text/html" },
          });
        }

        // Stage 4 (:c2:r1, fresh cookie): 200.
        expect(cookie).toBe("sucuri_cloudproxy_uuid_abcdef012=fedcba9876543210fedcba9876543210");
      }

      return new Response(
        makeListingPage(pageIdx, total, allRows.slice(pageIdx * 15, (pageIdx + 1) * 15)),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    });

    expect(ChunkRunOutcome.$is("Complete")(caseC.out)).toBe(true);
    expect(page48Stage).toBe(4);

    if (ChunkRunOutcome.$is("Complete")(caseC.out)) {
      expect(caseC.out.counts.accepted).toBe(1375);
    }

    // (d) Sending a solved cookie in the same chunk and still getting 307 fails closed immediately.
    const sameChunk307 = await runAllChunks("harrys-same-chunk-307-fail", async () => {
      return new Response(sucuriChallengeHtml, {
        status: 307,
        headers: { "content-type": "text/html" },
      });
    });

    expect(ChunkRunOutcome.$is("Failed")(sameChunk307.out)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(sameChunk307.out)) {
      expect(sameChunk307.out.reason).toContain("remained challenged");
    }
  });

  test("triggers Sucuri 307 challenge solver when PHPSESSID is sent without sucuri_cloudproxy_uuid_, and fails closed if 307 persists after sucuri cookie", async () => {
    const allRows = makeFullThreeYardRows();
    const total = allRows.length;

    const runAllChunks = async (
      runId: string,
      fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>,
    ) => {
      const partStore = createInMemoryPartStore();
      const http = createHttpTransportAdapter(fetchImpl);
      let clockMs = Date.parse("2026-12-29T06:00:00.000Z");
      let cursor: EngineCursorEnvelope | null = null;

      for (;;) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: HARRYS_SOURCE,
            day: "2026-12-29",
            runId,
            cursor,
            partStore,
            transports: { adapters: new Map([["http", http]]) },
            now: () => clockMs,
            sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          }),
        );

        if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
          continue;
        }

        return out;
      }
    };

    const page0SeenCookies: (string | null)[] = [];

    const recovered = await runAllChunks("harrys-phpsessid-307", async (input, init) => {
      const url = input instanceof URL ? input.href : input;
      const cookie = new Headers(init?.headers).get("cookie");

      if (url === "https://wegotused.com/contact/") {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "PHPSESSID=sess999; Path=/");

        return new Response(contactHtml, { status: 200, headers });
      }

      const pageIdx = Number(new URL(url).searchParams.get("inv[page]"));

      if (pageIdx === 0) {
        page0SeenCookies.push(cookie);

        if (cookie === null || !cookie.includes("sucuri_cloudproxy_uuid_")) {
          return new Response(sucuriChallengeHtml, {
            status: 307,
            headers: { "content-type": "text/html" },
          });
        }
      }

      return new Response(
        makeListingPage(pageIdx, total, allRows.slice(pageIdx * 15, (pageIdx + 1) * 15)),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    });

    expect(ChunkRunOutcome.$is("Complete")(recovered)).toBe(true);
    expect(page0SeenCookies).toEqual([
      "PHPSESSID=sess999",
      "PHPSESSID=sess999; sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    ]);

    if (ChunkRunOutcome.$is("Complete")(recovered)) {
      expect(recovered.counts.accepted).toBe(1375);
    }

    const persistentFail = await runAllChunks("harrys-phpsessid-307-persist", async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === "https://wegotused.com/contact/") {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "PHPSESSID=sess999; Path=/");

        return new Response(contactHtml, { status: 200, headers });
      }

      return new Response(sucuriChallengeHtml, {
        status: 307,
        headers: { "content-type": "text/html" },
      });
    });

    expect(ChunkRunOutcome.$is("Failed")(persistentFail)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(persistentFail)) {
      expect(persistentFail.reason).toContain("remained challenged");
    }
  });
});
