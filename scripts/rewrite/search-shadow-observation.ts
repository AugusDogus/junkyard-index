import { z } from "zod/v4";
import { HiddenSources } from "../../src/lib/hidden-source";
import {
  canonical,
  decodeWire,
  grant,
  precision,
  rawPage,
  requestBatch,
  responseBatch,
  templates,
} from "../../src/lib/search-shadow-page";
export type { ObservedGrant } from "../../src/lib/search-shadow-page";

// Both batches must come from one successfully completed transport attempt.
// Production browser and SSR adapters are deliberately outside this offline judge.
export function projectShadowBatch(input: {
  templates: unknown;
  grant: unknown;
  request: unknown;
  response: unknown;
}) {
  const approved = templates.safeParse(input.templates);
  const access = grant.safeParse(input.grant);
  const request = requestBatch.safeParse(input.request);
  const response = responseBatch.safeParse(input.response);
  if (
    !approved.success ||
    !access.success ||
    !request.success ||
    !response.success ||
    request.data.requests.length !== response.data.results.length
  )
    return { kind: "unpaired-or-invalid" } as const;
  const hidden = HiddenSources.of(access.data.hiddenSources);
  const byShape = new Map(
    approved.data.map(({ id, ...body }) => [
      canonical(HiddenSources.exclude(hidden, body)),
      id,
    ]),
  );
  if (
    byShape.size !== approved.data.length ||
    new Set(byShape.values()).size !== approved.data.length
  )
    return { kind: "unpaired-or-invalid" } as const;
  const receipts = [];
  let outsidePanel = 0;
  let invalidPage = 0;
  for (const [ordinal, body] of request.data.requests.entries()) {
    const wire = decodeWire(body);
    const id = wire && byShape.get(canonical(wire));
    if (id === undefined || id === null) {
      outsidePanel++;
      continue;
    }
    const parsed = rawPage.safeParse(response.data.results[ordinal]);
    if (!parsed.success) {
      invalidPage++;
      continue;
    }
    const page = parsed.data;
    const countPrecision = precision(page);
    const orderedVins = page.hits.map((hit) => hit.objectID);
    if (
      !countPrecision ||
      orderedVins.length > page.hitsPerPage ||
      new Set(orderedVins).size !== orderedVins.length
    ) {
      invalidPage++;
      continue;
    }
    receipts.push({
      template: id,
      ordinal,
      grant: access.data,
      effectivePage: page.page,
      effectiveHitsPerPage: page.hitsPerPage,
      total: page.nbHits,
      countPrecision,
      orderedVins,
    });
  }
  return {
    kind: "observed",
    batchSize: request.data.requests.length,
    receipts,
    outsidePanel,
    invalidPage,
  } as const;
}

if (import.meta.main) {
  const [filename] = process.argv.slice(2);
  if (!filename) throw new Error("Pass a private offline capture packet.");
  const packet: unknown = await Bun.file(filename).json();
  const input = z
    .object({
      templates: z.unknown(),
      grant: z.unknown(),
      request: z.unknown(),
      response: z.unknown(),
    })
    .strict()
    .parse(packet);
  const result = projectShadowBatch(input);
  if (result.kind !== "observed")
    throw new Error("Capture packet could not be paired.");
  console.log(
    JSON.stringify({
      batchSize: result.batchSize,
      matchedPages: result.receipts.length,
      orderedVins: result.receipts.reduce(
        (count, row) => count + row.orderedVins.length,
        0,
      ),
      outsidePanel: result.outsidePanel,
      invalidPages: result.invalidPage,
    }),
  );
}
