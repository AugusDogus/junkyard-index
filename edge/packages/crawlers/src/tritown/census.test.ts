import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { runTritownCensus, TritownDocuments, TritownError } from "./census.ts";
import { ordinarySha256 } from "../ordinary-document.ts";
import { tritownPagePath } from "./target.ts";
import { TRITOWN_ORIGIN } from "./yard.ts";

function directory(nonce: string) {
  return `<html><body>865 Milton Grove Rd, Mount Joy, PA 17552 (717) 409-5279
  The list below represents the most up to date inventory at our location in Mount Joy.
  <select name="make"><option value="1">Chevrolet</option></select>
  <select id="wpcm-sort"><option value="power_kw-asc">Year</option></select>
  <input id="wpcm-listings-nonce" value="${nonce}">
  <script>var wpcm = {"ajax_url_get_vehicles":"https://tritownautosalvage.com/?wpcm-ajax=get_vehicle_results"};</script></body></html>`;
}

const vin = (id: number) => "2CNALBEW8A" + String(id).padStart(7, "0");

function pageBody(page: number, last: number) {
  const cards = Array.from({ length: 5 }, (_, index) => {
    const id = (page - 1) * 5 + index + 1;

    return `<li class="wpcm-listings-item"><a href="${TRITOWN_ORIGIN}/vehicle/donor-${id}/"><h3>${id === 1 ? "2010 Unknown" : "2010 Chevy Equinox"}</h3><p>Row 2A Vin# ${vin(id)}</p></a></li>`;
  });

  const links = [`<span class="current">${page}</span>`];

  if (page > 1) links.push('<a class="prev" data-page="prev">Previous</a>');

  if (page < last)
    links.push(`<a data-page="${last}">${last}</a><a class="next" data-page="next">Next</a>`);

  return JSON.stringify({ listings: cards.join(""), pagination: links.join("") });
}

function crawl(previous: number, corruptOrdinal?: number) {
  const requests: string[] = [];
  let nonce = "aaaaaaaaaa";

  const run = runTritownCensus(previous).pipe(
    Effect.provideService(TritownDocuments, {
      read: (target, ordinal) => {
        expect(ordinal).toBe(requests.length);
        requests.push(target);

        if (ordinal === corruptOrdinal) return Effect.succeed(Uint8Array.of(0xff));

        if (target === TRITOWN_ORIGIN + "/cars/") {
          nonce = ordinal === 0 ? "aaaaaaaaaa" : "bbbbbbbbbb";

          return Effect.succeed(new TextEncoder().encode(directory(nonce)));
        }

        const page = Number(new URL(target).searchParams.get("page"));

        if (target !== TRITOWN_ORIGIN + tritownPagePath(page, nonce))
          return Effect.fail(
            new TritownError({ operation: "test", message: "Unexpected request" }),
          );

        return Effect.succeed(new TextEncoder().encode(pageBody(page, 32)));
      },
    }),
  );

  return { run, requests };
}

test("discovers all pages, refreshes the directory, and seals each chunk's independent VIN membership", async () => {
  const { run, requests } = crawl(160);
  const result = await Effect.runPromise(run);
  expect(result.vehicles).toHaveLength(159);
  expect(result.observedVins).toEqual([vin(1)]);
  expect(result.accounting.recordsProcessed).toBe(160);
  expect(result.accounting.recordsRejected).toBe(1);
  expect(result.evidence.requests).toBe(34);
  expect(requests.filter((u) => u === TRITOWN_ORIGIN + "/cars/")).toHaveLength(2);
  expect(requests[17]).toBe(TRITOWN_ORIGIN + "/cars/");

  const dig = (from: number, to: number, presence: string[]) =>
    ordinarySha256(
      JSON.stringify([
        Array.from({ length: to - from + 1 }, (_, i) =>
          JSON.stringify([vin(from + i), "mount-joy"]),
        ).sort(),
        presence,
      ]),
    );

  expect(result.evidence.checkpoints).toEqual([
    { pagesBefore: 0, pagesAfter: 16, snapshotSha256: dig(2, 80, [vin(1)]) },
    { pagesBefore: 16, pagesAfter: 32, snapshotSha256: dig(81, 160, []) },
  ]);
});

test("rejects a terminal census below the incumbent drift floor and stops on invalid native UTF-8", async () => {
  for (const { run } of [crawl(400), crawl(160, 2)]) {
    const result = await Effect.runPromise(Effect.result(run));
    expect(Result.isFailure(result)).toBe(true);
  }
});
