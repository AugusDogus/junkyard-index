import type { OrdinaryProviderArchive } from "./ordinary-provider-archive";
import {
  mergePontiacMappings,
  pontiacQueries,
  pontiacSearchPath,
  type PontiacMapping,
} from "./pontiac-catalog";
import { PontiacDetailSchema, PontiacResponses } from "./pontiac-record";
import { parsePontiacContact, PONTIAC_ORIGIN } from "./pontiac-yard-metadata";

type Attempt = OrdinaryProviderArchive["attempts"][number];

// Follow the original catalog answers to determine the next requested address.
// A missing detail consumes exactly one discovered donor ID.
export function validatePontiacDonorReceipts(
  checkpoints: readonly OrdinaryProviderArchive[],
) {
  const completed: Attempt[] = [];
  for (const chunk of checkpoints) {
    let pending: string | undefined;
    let retries = 0;
    const pages = chunk.checkpoint.pagesAfter - chunk.checkpoint.pagesBefore;
    if (pages < 1 || pages > 32)
      throw Error("Pontiac archive exceeds its checkpoint request range.");
    for (const attempt of chunk.attempts) {
      if (pending !== undefined && attempt.target !== pending)
        throw Error("Pontiac retry changed the pending request address.");
      if (attempt.document || attempt.missingDetail) {
        completed.push(attempt);
        pending = undefined;
        retries = 0;
      } else {
        pending = attempt.target;
        if (
          ++retries > 2 ||
          (attempt.status !== null &&
            ![429, 502, 503, 504].includes(attempt.status))
        )
          throw Error(
            "Pontiac archive contains an unexplained failed request.",
          );
      }
    }
    if (pending !== undefined)
      throw Error("Pontiac checkpoint ends with an unresolved request.");
  }

  let index = 0;
  function take(path: string) {
    const attempt = completed[index++];
    if (!attempt || attempt.target !== PONTIAC_ORIGIN + path)
      throw Error(
        "Pontiac catalog response order differs from its directory or donor identities.",
      );
    return attempt;
  }
  function json(path: string): unknown {
    const { document } = take(path);
    if (!document)
      throw Error("Pontiac catalog lookup is missing its original body.");
    return JSON.parse(document.text);
  }

  parsePontiacContact(take("/used-car-parts-pontiac").document?.text ?? "");
  const controls = PontiacResponses.controls.parse(
    json("/api/vehicles/recent/105"),
  );
  const years = PontiacResponses.years.parse(json("/api/vehicles/years"));
  const pairs: { year: number; make: string }[] = [];
  for (const { modelYear: year } of years.sort(
    (a, b) => b.modelYear - a.modelYear,
  )) {
    const makes = PontiacResponses.makes.parse(
      json("/api/vehicles/make/" + year),
    );
    for (const { vehicleMake: make } of makes) pairs.push({ year, make });
  }
  let mappings: PontiacMapping[] = [];
  for (const pair of pairs) {
    const models = PontiacResponses.models.parse(
      json(
        "/api/vehicles/model/" +
          pair.year +
          "/" +
          encodeURIComponent(pair.make),
      ),
    );
    mappings = mergePontiacMappings(
      mappings,
      models.map((model) => ({ ...pair, ...model })),
    );
  }
  const donors = new Set<number>();
  for (const query of pontiacQueries(mappings)) {
    const records = PontiacResponses.search.parse(
      json(pontiacSearchPath(query)),
    );
    for (const record of records) donors.add(record.vehicleID);
  }
  if (controls.some((control) => !donors.has(control.vehicleID)))
    throw Error("Pontiac search did not recover every recent donor control.");
  for (const id of donors) {
    const { document } = take("/api/vehicles/" + id);
    if (
      document &&
      PontiacDetailSchema.parse(JSON.parse(document.text)).vehicleID !== id
    )
      throw Error("Pontiac detail body belongs to a different donor.");
  }
  if (index !== completed.length)
    throw Error("Pontiac archive contains responses beyond its final donor.");
}
